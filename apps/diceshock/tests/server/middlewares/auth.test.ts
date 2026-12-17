import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HonoCtxEnv } from "@/shared/types";
import { createDatabase } from "../trpg/database";

vi.mock("@hono/auth-js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hono/auth-js")>();
  return {
    ...actual,
    getAuthUser: vi.fn(async () => ({
      token: { sub: "p1", phone: "13800000000", role: "customer" },
      user: { id: "p1", name: "P1" },
    })),
  };
});

let fixture: ReturnType<typeof createDatabase>;

beforeEach(() => {
  fixture = createDatabase();
  fixture.sqlite.exec(
    "UPDATE user_info SET phone=id; UPDATE user_info SET phone='13900000000' WHERE id='p1'",
  );
});

afterEach(() => fixture.sqlite.close());

describe("userInjMiddleware", () => {
  it("does not let a stale JWT phone overwrite the authoritative phone", async () => {
    const { userInjMiddleware } = await import(
      "@/server/middlewares/auth"
    );
    const app = new Hono<HonoCtxEnv>();
    app.use("*", userInjMiddleware);
    app.get("/", (c) => c.text("ok"));
    const response = await app.request("/", {}, {
      DB: fixture.d1,
    } as unknown as HonoCtxEnv["Bindings"]);
    expect(response.status).toBe(200);
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p1'")
        .get()?.phone,
    ).toBe("13900000000");
  });
});

describe("resolveSmsExistingLogin", () => {
  const kv = {
    get: async (key: string) =>
      key === "admin_phones" ? "wechat-token" : null,
    put: async () => {},
  } as unknown as KVNamespace;

  it("accepts a consistent SMS identity and merges duplicate phone users", async () => {
    const { resolveSmsExistingLogin } = await import(
      "@/server/middlewares/auth"
    );
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id IN ('p1','p2');
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
    );
    const result = await resolveSmsExistingLogin(
      { DB: fixture.d1, KV: kv } as unknown as HonoCtxEnv["Bindings"],
      "13800000000",
    );
    expect(result?.id).toBe("p2");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p1'")
        .get()?.disabled,
    ).toBe(1);
  });

  it("rejects a historical SMS credential after the phone was rebound", async () => {
    const { resolveSmsExistingLogin } = await import(
      "@/server/middlewares/auth"
    );
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13900000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
    );
    const result = await resolveSmsExistingLogin(
      { DB: fixture.d1, KV: kv } as unknown as HonoCtxEnv["Bindings"],
      "13800000000",
    );
    expect(result).toBeNull();
  });

  it("does not recreate an SMS credential revoked after the pre-read", async () => {
    const { resolveSmsExistingLogin } = await import(
      "@/server/middlewares/auth"
    );
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        "DELETE FROM account WHERE userId='p2' AND provider='SMS'",
      );
    });
    const result = await resolveSmsExistingLogin(
      { DB: fixture.d1, KV: kv } as unknown as HonoCtxEnv["Bindings"],
      "13800000000",
    );
    expect(result).toBeNull();
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM account WHERE userId='p2' AND provider='SMS'",
        )
        .get()?.n,
    ).toBe(0);
  });

  it("rejects an OAuth callback carrying an invalidated session cookie", async () => {
    const { oauthCallbackSessionGuard } = await import(
      "@/server/middlewares/auth"
    );
    const { getAuthUser } = await import("@hono/auth-js");
    vi.mocked(getAuthUser).mockResolvedValueOnce(null);
    const app = new Hono();
    app.use("/api/auth/*", oauthCallbackSessionGuard);
    app.get("/api/auth/callback/wechat-open", (c) => c.text("linked"));
    const response = await app.request(
      "http://localhost/api/auth/callback/wechat-open",
      { headers: { cookie: "__Secure-authjs.session-token.0=stale" } },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("rejects a disabled SMS identity", async () => {
    const { resolveSmsExistingLogin } = await import(
      "@/server/middlewares/auth"
    );
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       UPDATE user SET disabled=1 WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
    );
    const result = await resolveSmsExistingLogin(
      { DB: fixture.d1, KV: kv } as unknown as HonoCtxEnv["Bindings"],
      "13800000000",
    );
    expect(result).toBeNull();
  });
});
