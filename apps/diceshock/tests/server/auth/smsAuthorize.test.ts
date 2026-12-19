import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  authorizeSmsLogin,
  SMS_AUTH_PROVIDER_ID,
} from "@/server/middlewares/auth";
import {
  consumeSmsCode,
  issueSmsCode,
} from "@/server/services/smsCode";
import { createDatabase } from "../trpg/database";

let fixture: ReturnType<typeof createDatabase>;
let kv: Map<string, string>;
let env: { DB: D1Database; KV: KVNamespace };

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
  };
});

afterEach(() => fixture.sqlite.close());

const phone = "13700000000";
const code = "123456";

describe("SMS credentials authorize", () => {
  it("exports the sms provider id and rejects malformed payloads", async () => {
    expect(SMS_AUTH_PROVIDER_ID).toBe("sms");
    expect(await authorizeSmsLogin(env, null)).toBeNull();
    expect(await authorizeSmsLogin(env, {})).toBeNull();
    expect(
      await authorizeSmsLogin(env, { phone: 13800000000, code }),
    ).toBeNull();
    expect(
      await authorizeSmsLogin(env, { phone, code: "" }),
    ).toBeNull();
    expect(
      await authorizeSmsLogin(env, { phone, code: "12345" }),
    ).toBeNull();
    expect(
      await authorizeSmsLogin(env, { phone, code: "abcdef" }),
    ).toBeNull();
  });

  it("rejects missing, expired, wrong and reused codes", async () => {
    expect(await authorizeSmsLogin(env, { phone, code })).toBeNull();

    await issueSmsCode(env.DB, env.KV, phone, code, 300);
    expect(await authorizeSmsLogin(env, { phone, code: "000000" })).toBeNull();

    fixture.sqlite.exec(
      `UPDATE sms_codes SET expires_at = ${Date.now() - 1} WHERE phone='${phone}'`,
    );
    expect(await authorizeSmsLogin(env, { phone, code })).toBeNull();

    await issueSmsCode(env.DB, env.KV, phone, code, 300);
    const first = await authorizeSmsLogin(env, { phone, code });
    expect(first?.phone).toBe(phone);
    expect(await authorizeSmsLogin(env, { phone, code })).toBeNull();
  });

  it("locks a code after five failed attempts", async () => {
    await issueSmsCode(env.DB, env.KV, phone, code, 300);
    for (let i = 0; i < 5; i++) {
      expect(
        await authorizeSmsLogin(env, { phone, code: "000000" }),
      ).toBeNull();
    }
    expect(await authorizeSmsLogin(env, { phone, code })).toBeNull();
    expect(await consumeSmsCode(env.DB, env.KV, phone, code)).toBe(false);
  });

  it("creates user, profile and SMS account atomically on first registration", async () => {
    await issueSmsCode(env.DB, env.KV, phone, code, 300);
    const user = await authorizeSmsLogin(env, { phone, code });
    const userId = user?.id ?? "";
    expect(user?.phone).toBe(phone);
    const info = fixture.sqlite
      .prepare("SELECT phone FROM user_info WHERE phone=?")
      .get(phone);
    expect(info).toBeTruthy();
    expect(
      fixture.sqlite
        .prepare(
          "SELECT providerAccountId FROM account WHERE userId=? AND provider='SMS'",
        )
        .get(userId),
    ).toBeTruthy();
    expect(
      fixture.sqlite
        .prepare("SELECT auth_version FROM user WHERE id=?")
        .get(userId)?.auth_version,
    ).toBe(0);
  });

  it("accepts an existing SMS identity only when the profile still matches", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='14000000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
    );
    await issueSmsCode(env.DB, env.KV, "13800000000", code, 300);
    expect(
      await authorizeSmsLogin(env, {
        phone: "13800000000",
        code,
      }),
    ).toBeNull();

    fixture.sqlite.exec(
      "UPDATE user_info SET phone='13800000000' WHERE id='p2'",
    );
    await issueSmsCode(env.DB, env.KV, "13800000000", code, 300);
    const user = await authorizeSmsLogin(env, {
      phone: "13800000000",
      code,
    });
    expect(user?.id).toBe("p2");
    expect(user?.phone).toBe("13800000000");
  });

  it("consumes a code only once under concurrent authorize calls", async () => {
    await issueSmsCode(env.DB, env.KV, phone, code, 300);
    const results = await Promise.all([
      authorizeSmsLogin(env, { phone, code }),
      authorizeSmsLogin(env, { phone, code }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_info WHERE phone=?")
        .get(phone)?.n,
    ).toBe(1);
  });
});
