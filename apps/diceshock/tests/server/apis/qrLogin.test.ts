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
let kvStore: Map<string, string>;
let kvPutOptions: Map<string, { expirationTtl?: number }>;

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

  kvStore = new Map();
  kvPutOptions = new Map();
  env = {
    DB: fixture.d1,
    KV: {
      get: async (key: string) => kvStore.get(key) ?? null,
      put: async (
        key: string,
        value: string,
        options?: { expirationTtl?: number },
      ) => {
        kvStore.set(key, value);
        kvPutOptions.set(key, options ?? {});
      },
      delete: async (key: string) => {
        kvStore.delete(key);
      },
    },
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

describe("QR login browser binding", () => {
  it("does not disclose or exchange a QR without the creating browser cookie", async () => {
    const { qrId, cookie } = await createQr();

    expect((await status(qrId)).status).toBe(403);

    const confirm = await app.request(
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
    expect(confirm.status).toBe(200);

    // A different browser that only knows the qrId still gets nothing.
    expect((await status(qrId)).status).toBe(403);

    const confirmed = await status(qrId, cookie);
    expect(confirmed.status).toBe(200);
    const payload = (await confirmed.json()) as {
      status: string;
      confirmToken?: string;
    };
    expect(payload.status).toBe("confirmed");
    expect(payload.confirmToken).toBeTruthy();

    const exchange = await app.request(
      "/api/qr-login/exchange",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ qrId, confirmToken: payload.confirmToken }),
      },
      env,
    );
    expect(exchange.status).toBe(403);
  });

  it("exchanges once for the creating browser and consumes the QR", async () => {
    const { qrId, cookie } = await createQr();
    await app.request(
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
    const payload = (await (await status(qrId, cookie)).json()) as {
      confirmToken?: string;
    };

    const exchange = await app.request(
      "/api/qr-login/exchange",
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ qrId, confirmToken: payload.confirmToken }),
      },
      env,
    );
    expect(exchange.status).toBe(200);
    expect(await exchange.json()).toEqual({ ok: true });

    const after = await status(qrId, cookie);
    expect(await after.json()).toEqual({ status: "expired" });
  });

  it("rejects a cookie from another QR", async () => {
    const first = await createQr();
    const second = await createQr();
    expect((await status(second.qrId, first.cookie)).status).toBe(403);
  });

  it("keeps the original absolute expiry when confirming near the deadline", async () => {
    const base = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(base);
    const { qrId, cookie } = await createQr();
    const pending = JSON.parse(
      kvStore.get(`qr-login:${qrId}`) ?? "{}",
    ) as { expiresAt?: number };
    expect(pending.expiresAt).toBe(base + 300_000);

    vi.setSystemTime(base + 250_000);
    const confirm = await app.request(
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
    expect(confirm.status).toBe(200);

    const confirmed = JSON.parse(
      kvStore.get(`qr-login:${qrId}`) ?? "{}",
    ) as { expiresAt?: number };
    expect(confirmed.expiresAt).toBe(pending.expiresAt);
    const ttl = kvPutOptions.get(`qr-login:${qrId}`)?.expirationTtl ?? 0;
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(50);

    // The browser cookie is still valid right after confirmation.
    expect((await status(qrId, cookie)).status).toBe(200);
  });
});
