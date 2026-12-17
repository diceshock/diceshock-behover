import { encode } from "@auth/core/jwt";
import db from "@lib/db";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { nanoid } from "nanoid/non-secure";
import { DASH_ROLES } from "@/shared/constants";
import type { HonoCtxEnv } from "@/shared/types";
import { miniappAccount } from "../services/miniappAuth";

export const qrLoginRoutes = new Hono<HonoCtxEnv>();

const QR_TTL = 300; // seconds
const COOKIE_PREFIX = "ds_qr_";

type QrRow = {
  id: string;
  creator_token: string;
  status: "pending" | "confirmed" | "consumed";
  user_id: string | null;
  confirm_token: string | null;
  expires_at: number;
  auth_version: number | null;
};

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
    maxAge: QR_TTL + 30,
    secure: isSecure(c),
  });
}

const selectQr =
  "SELECT id, creator_token, status, user_id, confirm_token, expires_at, auth_version FROM qr_login_sessions WHERE id = ?";

async function loadQr(c: Context<HonoCtxEnv>, qrId: string) {
  return c.env.DB.prepare(selectQr).bind(qrId).first<QrRow>();
}

function qrCookieMatches(
  c: Context<HonoCtxEnv>,
  qrId: string,
  row: QrRow,
): boolean {
  const cookie = getCookie(c, qrCookieName(qrId));
  return Boolean(cookie && row.creator_token && cookie === row.creator_token);
}

qrLoginRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});

qrLoginRoutes.onError((error, c) => {
  if (error instanceof HTTPException)
    return c.json({ message: error.message }, error.status);
  console.error("[qr-login]", error);
  return c.json({ message: "扫码登录服务暂时不可用" }, 500);
});

// ─── POST /create — Web client creates a QR session ─────────────
qrLoginRoutes.post("/create", async (c) => {
  const qrId = nanoid(24);
  const creatorToken = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + QR_TTL * 1000;

  await c.env.DB.prepare(
    `INSERT INTO qr_login_sessions
       (id, creator_token, status, expires_at, create_at)
     VALUES (?, ?, 'pending', ?, ?)`,
  )
    .bind(qrId, creatorToken, expiresAt, now)
    .run();

  // Opportunistic cleanup; the table is tiny and each row is short-lived.
  await c.env.DB.prepare("DELETE FROM qr_login_sessions WHERE expires_at < ?")
    .bind(now - 86400000)
    .run();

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

  const now = Date.now();
  const qrId = body.qrId;

  // Verify user has a dash-eligible role before claiming the QR.
  const user = await db(c.env.DB).query.users.findFirst({
    where: (u, { eq }) => eq(u.id, account.id),
    columns: { id: true, role: true, name: true, auth_version: true },
  });
  if (!user || !DASH_ROLES.has(user.role)) {
    return c.json({ message: "当前账号无后台权限" }, 403);
  }

  const confirmToken = crypto.randomUUID();
  const sessionVersion = account.authVersion ?? 0;
  const sessionRole = account.role ?? user.role;
  const confirmed = await c.env.DB.prepare(
    `UPDATE qr_login_sessions
        SET status = 'confirmed', user_id = ?, confirm_token = ?, auth_version = ?
      WHERE id = ? AND status = 'pending' AND expires_at > ?
        AND EXISTS (
          SELECT 1 FROM session s
          WHERE s.sessionToken = ? AND s.userId = ? AND s.auth_version = ? AND s.expires > ?
        )
        AND EXISTS (
          SELECT 1 FROM "user" u
          WHERE u.id = ? AND u.disabled = 0 AND u.auth_version = ? AND u.role = ?
        )
      RETURNING id`,
  )
    .bind(
      user.id,
      confirmToken,
      sessionVersion,
      qrId,
      now,
      account.sessionToken ?? "",
      user.id,
      sessionVersion,
      now,
      user.id,
      sessionVersion,
      sessionRole,
    )
    .all<{ id: string }>();

  if ((confirmed.results?.length ?? 0) === 0) {
    const row = await loadQr(c, qrId);
    if (!row || row.expires_at <= now)
      return c.json({ message: "二维码已过期" }, 410);
    return c.json({ message: "二维码已被使用" }, 409);
  }

  return c.json({ ok: true, role: user.role });
});

// ─── GET /status — Web client polls for confirmation ─────────────
qrLoginRoutes.get("/status", async (c) => {
  const qrId = c.req.query("qrId");
  if (!qrId) return c.json({ message: "参数无效" }, 400);
  if (!getCookie(c, qrCookieName(qrId)))
    return c.json({ message: "请在同一浏览器完成扫码登录" }, 403);

  const row = await loadQr(c, qrId);
  if (!row) return c.json({ status: "expired" });
  if (!qrCookieMatches(c, qrId, row))
    return c.json({ message: "登录凭证无效" }, 403);
  if (row.expires_at <= Date.now()) return c.json({ status: "expired" });

  if (row.status === "pending") return c.json({ status: "pending" });

  if (row.status === "confirmed") {
    return c.json({
      status: "confirmed",
      userId: row.user_id,
      confirmToken: row.confirm_token,
    });
  }

  return c.json({ status: "expired" });
});

// ─── POST /exchange — Web client exchanges confirmToken for session ──
qrLoginRoutes.post("/exchange", async (c) => {
  const body = await c.req
    .json<{ qrId: string; confirmToken: string }>()
    .catch(() => null);
  if (!body?.qrId || !body?.confirmToken) {
    return c.json({ message: "参数无效" }, 400);
  }

  const row = await loadQr(c, body.qrId);
  if (!row) return c.json({ message: "二维码已过期" }, 410);
  if (!qrCookieMatches(c, body.qrId, row))
    return c.json({ message: "登录凭证无效" }, 403);
  if (row.expires_at <= Date.now())
    return c.json({ message: "二维码已过期" }, 410);

  // Atomic one-time consumption: only the request that flips the row wins.
  const now = Date.now();
  const consumed = await c.env.DB.prepare(
    `UPDATE qr_login_sessions
        SET status = 'consumed'
      WHERE id = ? AND status = 'confirmed' AND confirm_token = ? AND expires_at > ?
        AND COALESCE(auth_version, 0) = (
          SELECT auth_version FROM "user" WHERE id = qr_login_sessions.user_id AND disabled = 0
        )
      RETURNING user_id, auth_version`,
  )
    .bind(body.qrId, body.confirmToken, now)
    .all<{ user_id: string; auth_version: number | null }>();

  const consumedRow = consumed.results?.[0];
  if (!consumedRow) {
    const current = await loadQr(c, body.qrId);
    if (!current || current.expires_at <= now)
      return c.json({ message: "二维码已过期" }, 410);
    return c.json({ message: "确认凭证无效" }, 403);
  }

  const user = await db(c.env.DB).query.users.findFirst({
    where: (u, { eq }) => eq(u.id, consumedRow.user_id),
    columns: {
      id: true,
      name: true,
      role: true,
      disabled: true,
      auth_version: true,
    },
  });
  if (
    !user ||
    user.disabled ||
    !DASH_ROLES.has(user.role) ||
    (consumedRow.auth_version ?? 0) !== user.auth_version
  ) {
    return c.json({ message: "当前账号无后台权限" }, 403);
  }

  deleteCookie(c, qrCookieName(body.qrId), { path: "/api/qr-login" });

  // Derive cookie name consistent with Auth.js defaultCookies()
  const useSecure = isSecure(c);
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
      authVersion: user.auth_version,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60, // 30 days
    },
    maxAge: 30 * 24 * 60 * 60,
  });

  setCookie(c, cookieName, jwtToken, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
    secure: useSecure,
  });

  return c.json({ ok: true });
});
