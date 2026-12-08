/**
 * UGC review gate: production must fail closed when WeChat credentials are
 * missing, while an explicit local/test opt-in may skip review.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GQLContext } from "@/server/graphql/context";
import { assertPublicText } from "@/server/services/ugc";
import { createActiveDatabase } from "../actives/database";

let fixture: ReturnType<typeof createActiveDatabase>;

const kv = {
  get: async () => "cached-token",
  put: async () => undefined,
};

type CtxOptions = {
  userId?: string | null;
  role?: string;
  env?: Record<string, unknown>;
};

function context({
  userId = "alice",
  role = "customer",
  env = {},
}: CtxOptions = {}): GQLContext {
  return {
    db: fixture.db,
    role,
    userId,
    preferredStoreId: null,
    env: {
      DB: fixture.d1,
      KV: kv,
      AUTH_URL: "https://diceshock.com",
      ...env,
    } as unknown as GQLContext["env"],
  } as unknown as GQLContext;
}

const prodCredentials = {
  DS_WECHAT_MINI_APP_ID: "wx-test",
  DS_WECHAT_MINI_APP_SECRET: "secret",
};

function mockWechat(payload: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => payload })),
  );
}

beforeEach(() => {
  fixture = createActiveDatabase();
});

afterEach(() => {
  fixture.sqlite.close();
  vi.unstubAllGlobals();
});

describe("public UGC review", () => {
  it("1 | skips review only for an explicit local origin", async () => {
    await expect(
      assertPublicText(
        context({ env: { AUTH_URL: "http://127.0.0.1:5173" } }),
        ["local draft"],
      ),
    ).resolves.toBeUndefined();
  });

  it("2 | skips review behind an explicit test switch", async () => {
    await expect(
      assertPublicText(context({ env: { UGC_REVIEW_MODE: "skip" } }), ["test"]),
    ).resolves.toBeUndefined();
  });

  it("3 | fails closed in production when credentials are missing", async () => {
    const prod = context();
    // Any other explicit mode also enforces review.
    const enforced = context({ env: { UGC_REVIEW_MODE: "enforce" } });
    await expect(assertPublicText(prod, ["hello"])).rejects.toThrow(
      "内容审核暂时不可用",
    );
    await expect(assertPublicText(enforced, ["hello"])).rejects.toThrow(
      "内容审核暂时不可用",
    );
  });

  it("4 | requires a miniapp openid for non-staff web accounts", async () => {
    await expect(
      assertPublicText(
        context({ userId: "bob", env: prodCredentials }),
        ["web post"],
      ),
    ).rejects.toThrow("请先在小程序内登录");
  });

  it("5 | lets staff publish without an openid", async () => {
    await expect(
      assertPublicText(
        context({ userId: "staff", role: "staff", env: prodCredentials }),
        ["staff post"],
      ),
    ).resolves.toBeUndefined();
  });

  it("6 | accepts content WeChat passes", async () => {
    mockWechat({ result: { suggest: "pass" } });
    await expect(
      assertPublicText(context({ env: prodCredentials }), ["ok"]),
    ).resolves.toBeUndefined();
  });

  it("7 | sends review-suggested content to manual review", async () => {
    mockWechat({ result: { suggest: "review" } });
    await expect(
      assertPublicText(context({ env: prodCredentials }), ["maybe"]),
    ).rejects.toThrow("人工审核");
  });

  it("8 | rejects risky content", async () => {
    mockWechat({ result: { suggest: "risky" } });
    await expect(
      assertPublicText(context({ env: prodCredentials }), ["bad"]),
    ).rejects.toThrow("不适合展示");
    mockWechat({ errcode: 87014 });
    await expect(
      assertPublicText(context({ env: prodCredentials }), ["bad"]),
    ).rejects.toThrow("不适合展示");
  });

  it("9 | fails closed when the review API errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    await expect(
      assertPublicText(context({ env: prodCredentials }), ["hello"]),
    ).rejects.toThrow("内容审核暂时不可用");
  });

  it("10 | ignores empty public text", async () => {
    await expect(assertPublicText(context(), [null, "  "])).resolves.toBeUndefined();
  });
});
