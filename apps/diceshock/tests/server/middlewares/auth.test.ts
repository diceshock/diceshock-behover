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
    "UPDATE user_info SET phone='13900000000' WHERE id='p1'",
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
