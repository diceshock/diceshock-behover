import { createHash } from "node:crypto";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HonoCtxEnv } from "@/shared/types";
import { qrLoginRoutes } from "@/server/apis/qrLogin";
import { createDatabase } from "../trpg/database";

let fixture: ReturnType<typeof createDatabase>;
let app: Hono<HonoCtxEnv>;
let env: HonoCtxEnv["Bindings"];
let miniappToken: string;

function cookiePair(response: Response): string {
  const raw = response.headers.get("set-cookie");
  if (!raw) throw new Error("expected a Set-Cookie header");
  return raw.split(";")[0]?.trim() ?? "";
}

beforeEach(() => {
  fixture = createDatabase();
  fixture.sqlite.exec("UPDATE user SET role='admin' WHERE id='p1'");
  miniappToken = `dsmini_${"a".repeat(36)}${"b".repeat(36)}`;
  const hash = createHash("sha256").update(miniappToken).digest("hex");
  fixture.sqlite
    .prepare("INSERT INTO session(sessionToken,userId,expires) VALUES (?,?,?)")
    .run(`ds-miniapp:${hash}`, "p1", Date.now() + 86400000);

  env = {
    DB: fixture.d1,
    AUTH_SECRET: "test-secret",
  } as unknown as HonoCtxEnv["Bindings"];
  app = new Hono<HonoCtxEnv>();
  app.route("/api/qr-login", qrLoginRoutes);
});
afterEach(() => {
  fixture.sqlite.close();
  vi.useRealTimers();
});

async function createQr() {
  const response = await app.request(
    "/api/qr-login/create",
    { method: "POST" },
    env,
  );
  const body = (await response.json()) as { qrId: string; code: string };
  return { qrId: body.qrId, code: body.code, cookie: cookiePair(response) };
}

async function status(qrId: string, cookie?: string) {
  return app.request(
    `/api/qr-login/status?qrId=${encodeURIComponent(qrId)}`,
    { headers: cookie ? { Cookie: cookie } : {} },
    env,
  );
}

async function confirm(qrId: string) {
  return app.request(
    "/api/qr-login/confirm",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${miniappToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ qrId }),
    },
    env,
  );
}

async function exchange(qrId: string, confirmToken: string, cookie?: string) {
  return app.request(
    "/api/qr-login/exchange",
    {
      method: "POST",
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ qrId, confirmToken }),
    },
    env,
  );
}

describe("QR login", () => {
  it("does not let a revoked session confirm even while another session exists", async () => {
    const { qrId, cookie } = await createQr();
    const otherToken = `dsmini_${"c".repeat(36)}${"d".repeat(36)}`;
    const otherHash = createHash("sha256").update(otherToken).digest("hex");
    fixture.sqlite
      .prepare("INSERT INTO session(sessionToken,userId,expires) VALUES (?,?,?)")
      .run(`ds-miniapp:${otherHash}`, "p1", Date.now() + 86400000);
    const revokedHash = createHash("sha256").update(miniappToken).digest("hex");
    fixture.sqlite
      .prepare("DELETE FROM session WHERE sessionToken=?")
      .run(`ds-miniapp:${revokedHash}`);
    expect((await confirm(qrId)).status).toBe(401);
    expect(
      fixture.sqlite
        .prepare("SELECT status FROM qr_login_sessions WHERE id=?")
        .get(qrId)?.status,
    ).toBe("pending");
    miniappToken = otherToken;
    expect((await confirm(qrId)).status).toBe(200);
    expect((await status(qrId, cookie)).status).toBe(200);
  });

  it("rejects exchange when the confirming user's auth_version changed", async () => {
    const { qrId, cookie } = await createQr();
    expect((await confirm(qrId)).status).toBe(200);
    const confirmedResponse = await status(qrId, cookie);
    const confirmed = (await confirmedResponse.json()) as {
      confirmToken: string;
    };
    fixture.sqlite.exec("UPDATE user SET auth_version=1 WHERE id='p1'");
    const response = await exchange(qrId, confirmed.confirmToken, cookie);
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("does not disclose or exchange a QR without the creating browser cookie", async () => {
    const { qrId, cookie } = await createQr();

    expect((await status(qrId)).status).toBe(403);
    expect((await confirm(qrId)).status).toBe(200);

    expect((await status(qrId)).status).toBe(403);
    const confirmed = await status(qrId, cookie);
    expect(confirmed.status).toBe(200);
    const payload = (await confirmed.json()) as {
      status: string;
      confirmToken?: string;
    };
    expect(payload.status).toBe("confirmed");
    expect(payload.confirmToken).toBeTruthy();

    expect(
      (await exchange(qrId, payload.confirmToken as string)).status,
    ).toBe(403);
  });

  it("exchanges once for the creating browser and consumes the QR", async () => {
    const { qrId, cookie } = await createQr();
    await confirm(qrId);
    const payload = (await (await status(qrId, cookie)).json()) as {
      confirmToken?: string;
    };

    const response = await exchange(
      qrId,
      payload.confirmToken as string,
      cookie,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });

    const after = await status(qrId, cookie);
    expect(await after.json()).toEqual({ status: "expired" });
  });

  it("rejects a cookie from another QR", async () => {
    const first = await createQr();
    const second = await createQr();
    expect((await status(second.qrId, first.cookie)).status).toBe(403);
  });

  it("expires at the original absolute deadline", async () => {
    const base = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(base);
    const { qrId, cookie } = await createQr();

    vi.setSystemTime(base + 301_000);
    expect(await (await status(qrId, cookie)).json()).toEqual({
      status: "expired",
    });
    expect((await confirm(qrId)).status).toBe(410);
  });

  it("consumes a confirmed QR atomically under concurrent exchanges", async () => {
    const { qrId, cookie } = await createQr();
    await confirm(qrId);
    const payload = (await (await status(qrId, cookie)).json()) as {
      confirmToken?: string;
    };

    const results = await Promise.all([
      exchange(qrId, payload.confirmToken as string, cookie),
      exchange(qrId, payload.confirmToken as string, cookie),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
  });

  it("lets only one of two concurrent confirmations win", async () => {
    const { qrId } = await createQr();
    const results = await Promise.all([confirm(qrId), confirm(qrId)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});
