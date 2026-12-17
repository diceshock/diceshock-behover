import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleSubscribe } from "@/server/apis/wechat/index";
import { createDatabase } from "../../trpg/database";

let fixture: ReturnType<typeof createDatabase>;
let kv: Map<string, string>;
let env: Record<string, unknown>;

beforeEach(() => {
  fixture = createDatabase();
  fixture.sqlite.exec(
    `UPDATE user_info SET phone=id;
     INSERT INTO wechat_unionid_claims(unionid,user_id,updated_at)
     VALUES ('union-sub','p2',0);`,
  );
  kv = new Map([
    ["unionid:union-sub", "p1"],
    ["wechat:mp:access_token", "token"],
  ]);
  env = {
    DB: fixture.d1,
    KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => {
        kv.set(key, value);
      },
      delete: async (key: string) => {
        kv.delete(key);
      },
    } as unknown as KVNamespace,
    WECHAT_MP_APP_ID: "app",
    WECHAT_MP_APP_SECRET: "secret",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes("user/info")
            ? { errcode: 0, unionid: "union-sub" }
            : { errcode: 0, errmsg: "ok" },
        ),
        { headers: { "Content-Type": "application/json" } },
      ),
    ),
  );
});
afterEach(() => {
  fixture.sqlite.close();
  vi.unstubAllGlobals();
});

it("does not bind when claim ownership changes after the pre-read", async () => {
  fixture.setBeforeBatch(() => {
    fixture.sqlite.exec(
      "UPDATE wechat_unionid_claims SET user_id='p1' WHERE unionid='union-sub'",
    );
  });
  await handleSubscribe({ env } as never, "race-openid");
  expect(
    fixture.sqlite
      .prepare(
        "SELECT count(*) AS n FROM account WHERE provider='wechat-mp-silent' AND providerAccountId='race-openid'",
      )
      .get()?.n,
  ).toBe(0);
  expect(kv.get("unionid:union-sub")).toBe("p1");
});

it("ignores the historical KV owner and binds by the D1 UnionID claim", async () => {
  await handleSubscribe({ env } as never, "new-openid");
  const rows = fixture.sqlite
    .prepare(
      "SELECT userId FROM account WHERE provider='wechat-mp-silent' AND providerAccountId='new-openid'",
    )
    .all();
  expect(rows).toEqual([{ userId: "p2" }]);
  expect(kv.get("unionid:union-sub")).toBe("p2");
});
