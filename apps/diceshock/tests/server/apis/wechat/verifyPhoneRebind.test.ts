import { afterEach, beforeEach, expect, it } from "vitest";
import { handleVerifyPhone } from "@/server/apis/wechat/tools/mutate";
import { issueSmsCode } from "@/server/services/smsCode";
import { createDatabase } from "../../trpg/database";

let fixture: ReturnType<typeof createDatabase>;
let kv: Map<string, string>;
let env: Parameters<typeof handleVerifyPhone>[0];

beforeEach(() => {
  fixture = createDatabase();
  fixture.sqlite.exec(
    "UPDATE user_info SET phone=id; UPDATE user_info SET phone='13900000000' WHERE id='p1'",
  );
  kv = new Map();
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
  } as unknown as Parameters<typeof handleVerifyPhone>[0];
});
afterEach(() => fixture.sqlite.close());

it("rebinds the official-account phone and SMS credential atomically", async () => {
  await issueSmsCode(env.DB, env.KV, "13800000000", "123456", 300);
  fixture.sqlite.exec(
    `UPDATE user_info SET phone=NULL WHERE id='p1';
     UPDATE user_info SET phone='13800000000' WHERE id='p2';`,
  );
  await handleVerifyPhone(env, "p1", "", {
    phone: "13800000000",
    code: "123456",
  });
  expect(
    fixture.sqlite.prepare("SELECT phone FROM user_info WHERE id='p1'").get()
      ?.phone,
  ).toBe("13800000000");
  expect(
    fixture.sqlite
      .prepare(
        "SELECT providerAccountId FROM account WHERE userId='p1' AND provider='SMS'",
      )
      .get()?.providerAccountId,
  ).toBe("13800000000");
  expect(
    fixture.sqlite
      .prepare("SELECT disabled FROM user WHERE id='p2'")
      .get()?.disabled,
  ).toBe(1);
});

it("leaves phone, SMS credential and privileges untouched when the merge is refused", async () => {
  await issueSmsCode(env.DB, env.KV, "13800000000", "123456", 300);
  fixture.sqlite.exec(
    `UPDATE user_info SET phone='13800000000' WHERE id='p2';
     UPDATE user SET role='staff' WHERE id='p2';
     UPDATE user_info SET phone='13900000000' WHERE id='p1';
     INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p1','credentials','SMS','13900000000');
     INSERT INTO user_credentials(user_id,password_hash,algorithm,salt,iterations,created_at,updated_at)
       VALUES ('p1','keep-password','scrypt','salt',1,0,0);`,
  );
  await expect(
    handleVerifyPhone(env, "p1", "", {
      phone: "13800000000",
      code: "123456",
    }),
  ).rejects.toThrow("高权限账号合并");
  expect(
    fixture.sqlite.prepare("SELECT phone FROM user_info WHERE id='p1'").get()
      ?.phone,
  ).toBe("13900000000");
  expect(
    fixture.sqlite
      .prepare(
        "SELECT providerAccountId FROM account WHERE userId='p1' AND provider='SMS'",
      )
      .get()?.providerAccountId,
  ).toBe("13900000000");
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM user_credentials WHERE user_id='p1'")
      .get()?.n,
  ).toBe(1);
  expect(
    fixture.sqlite
      .prepare("SELECT disabled FROM user WHERE id='p2'")
      .get()?.disabled,
  ).toBe(0);
});
