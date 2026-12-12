import { encode } from "@auth/core/jwt";
import db from "@lib/db";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { nanoid } from "nanoid/non-secure";
import { DASH_ROLES } from "@/shared/constants";
import type { HonoCtxEnv } from "@/shared/types";
import { miniappAccount } from "../services/miniappAuth";

export const qrLoginRoutes = new Hono<HonoCtxEnv>();

const QR_TTL = 300; // seconds
const KV_PREFIX = "qr-login:";
const COOKIE_PREFIX = "ds_qr_";

/**
 * Each QR is bound to the browser that created it. Without this cookie the
 * confirmToken is not disclosed, so someone who photographs the QR cannot
 * exchange it for the scanned user's session.
 */
const qrCookieName = (qrId: string) => `${COOKIE_PREFIX}${qrId}`;
const isSecure = (c: Context<HonoCtxEnv>) =>
  new URL(c.req.url).protocol === "https:";

function setQrCookie(c: Context<HonoCtxEnv>, qrId: string, token: string) {
  setCookie(c, qrCookieName(qrId), token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/api/qr-login",
    // Slightly longer than the QR itself so a confirmation near the deadline
    // is not lost while waiting for the next poll.
    maxAge: QR_TTL + 30,
    secure: isSecure(c),
  });
}

function qrCookieMatches(
  c: Context<HonoCtxEnv>,
  qrId: string,
  data: { creatorToken?: string },
): boolean {
  const cookie = getCookie(c, qrCookieName(qrId));
  return Boolean(cookie && data.creatorToken && cookie === data.creatorToken);
}

qrLoginRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});

qrLoginRoutes.onError((error, c) => {
  console.error("[qr-login]", error);
  return c.json({ message: "扫码登录服务暂时不可用" }, 500);
});

// ─── POST /create — Web client creates a QR session ─────────────
qrLoginRoutes.post("/create", async (c) => {
  const qrId = nanoid(24);
  const kvKey = `${KV_PREFIX}${qrId}`;
  const creatorToken = crypto.randomUUID();
  const expiresAt = Date.now() + QR_TTL * 1000;

  await c.env.KV.put(
    kvKey,
    JSON.stringify({ status: "pending", creatorToken, expiresAt }),
    {
      expirationTtl: QR_TTL,
    },
  );
  setQrCookie(c, qrId, creatorToken);

  return c.json({
    qrId,
    code: `ds-login:${qrId}`,
    expiresIn: QR_TTL,
  });
});

// ─── POST /confirm — Mini-app confirms the scan ─────────────────
qrLoginRoutes.post("/confirm", async (c) => {
  const authorization = c.req.header("Authorization");
  const account = await miniappAccount(c.env.DB, authorization);

  const body = await c.req.json<{ qrId: string }>().catch(() => null);
  if (!body?.qrId) return c.json({ message: "参数无效" }, 400);

  const kvKey = `${KV_PREFIX}${body.qrId}`;
  const raw = await c.env.KV.get(kvKey);
  if (!raw) return c.json({ message: "二维码已过期" }, 410);

  const data = JSON.parse(raw) as {
    status: string;
    creatorToken?: string;
    expiresAt?: number;
  };
  if (data.status !== "pending") {
    return c.json({ message: "二维码已被使用" }, 409);
  }

  // Keep the original absolute expiry: re-writing the KV entry must not
  // extend the login window beyond the QR's original lifetime.
  const expiresAt = data.expiresAt ?? Date.now() + QR_TTL * 1000;
  const remainingMs = expiresAt - Date.now();
  if (remainingMs <= 0) return c.json({ message: "二维码已过期" }, 410);

  // Verify user has a dash-eligible role
  const tdb = db(c.env.DB);
  const user = await tdb.query.users.findFirst({
    where: (u, { eq }) => eq(u.id, account.id),
    columns: { id: true, role: true, name: true },
  });
  if (!user || !DASH_ROLES.has(user.role)) {
    return c.json({ message: "当前账号无后台权限" }, 403);
  }

  const confirmToken = crypto.randomUUID();
  await c.env.KV.put(
    kvKey,
    JSON.stringify({
      status: "confirmed",
      creatorToken: data.creatorToken,
      expiresAt,
      userId: user.id,
      confirmToken,
    }),
    { expirationTtl: Math.max(1, Math.ceil(remainingMs / 1000)) },
  );

  return c.json({ ok: true, role: user.role });
});

// ─── GET /status — Web client polls for confirmation ─────────────
qrLoginRoutes.get("/status", async (c) => {
  const qrId = c.req.query("qrId");
  if (!qrId) return c.json({ message: "参数无效" }, 400);
  if (!getCookie(c, qrCookieName(qrId)))
    return c.json({ message: "请在同一浏览器完成扫码登录" }, 403);

  const kvKey = `${KV_PREFIX}${qrId}`;
  const raw = await c.env.KV.get(kvKey);
  if (!raw) return c.json({ status: "expired" });

  const data = JSON.parse(raw) as {
    status: string;
    creatorToken?: string;
    expiresAt?: number;
    userId?: string;
    confirmToken?: string;
  };
  if (!qrCookieMatches(c, qrId, data))
    return c.json({ message: "登录凭证无效" }, 403);
  if (data.expiresAt && data.expiresAt <= Date.now())
    return c.json({ status: "expired" });

  if (data.status === "pending") return c.json({ status: "pending" });

  if (data.status === "confirmed") {
    return c.json({
      status: "confirmed",
      userId: data.userId,
      confirmToken: data.confirmToken,
    });
  }

  return c.json({ status: data.status });
});

// ─── POST /exchange — Web client exchanges confirmToken for session ──
qrLoginRoutes.post("/exchange", async (c) => {
  const body = await c.req
    .json<{ qrId: string; confirmToken: string }>()
    .catch(() => null);
  if (!body?.qrId || !body?.confirmToken) {
    return c.json({ message: "参数无效" }, 400);
  }

  const kvKey = `${KV_PREFIX}${body.qrId}`;
  const raw = await c.env.KV.get(kvKey);
  if (!raw) return c.json({ message: "二维码已过期" }, 410);

  const data = JSON.parse(raw) as {
    status: string;
    creatorToken?: string;
    expiresAt?: number;
    userId?: string;
    confirmToken?: string;
  };
  if (!qrCookieMatches(c, body.qrId, data))
    return c.json({ message: "登录凭证无效" }, 403);
  if (data.expiresAt && data.expiresAt <= Date.now())
    return c.json({ message: "二维码已过期" }, 410);
  if (data.status !== "confirmed" || data.confirmToken !== body.confirmToken) {
    return c.json({ message: "确认凭证无效" }, 403);
  }

  // One-time consumption: delete the KV key and the browser binding.
  await c.env.KV.delete(kvKey);
  deleteCookie(c, qrCookieName(body.qrId), { path: "/api/qr-login" });

  // Verify user is still valid
  const tdb = db(c.env.DB);
  const user = await tdb.query.users.findFirst({
    where: (u, { eq }) => eq(u.id, data.userId as string),
    columns: { id: true, name: true, role: true, disabled: true },
  });
  if (!user || user.disabled || !DASH_ROLES.has(user.role)) {
    return c.json({ message: "当前账号无后台权限" }, 403);
  }

  // Derive cookie name consistent with Auth.js defaultCookies()
  const protocol = new URL(c.req.url).protocol;
  const useSecure = protocol === "https:";
  const cookieName = useSecure
    ? "__Secure-authjs.session-token"
    : "authjs.session-token";

  const secret =
    c.env.AUTH_SECRET ||
    (import.meta.env.DEV
      ? "diceshock-dev-secret-do-not-use-in-production"
      : "");

  // Encode a JWT matching the shape Auth.js callbacks produce
  const jwtToken = await encode({
    salt: cookieName,
    secret,
    token: {
      sub: user.id,
      name: user.name ?? "admin",
      role: user.role,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60, // 30 days
    },
    maxAge: 30 * 24 * 60 * 60,
  });

  // Set the session cookie
  setCookie(c, cookieName, jwtToken, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
    secure: useSecure,
  });

  return c.json({ ok: true });
});
