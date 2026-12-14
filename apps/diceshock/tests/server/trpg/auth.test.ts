import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  miniappAccount,
  miniappLogin,
  miniappLogout,
  miniappVerify,
} from "@/server/services/miniappAuth";
import { mergeByPhone } from "@/server/utils/phoneMerge";
import { createDatabase } from "./database";

const APP_ID = "wx2dea4e74c1ecc1c5";
const MINIAPP_PROVIDER = `wechat-miniapp:${APP_ID}`;

let fixture: ReturnType<typeof createDatabase>;
let env: Parameters<typeof miniappLogin>[0];
beforeEach(() => {
  fixture = createDatabase();
  fixture.sqlite.exec(
    "UPDATE user_info SET phone=id; UPDATE user_info SET phone='13800000000' WHERE id='p1'",
  );
  env = {
    DB: fixture.d1,
    KV: {
      get: vi.fn().mockResolvedValue("wechat-token"),
      put: vi.fn(),
    } as unknown as KVNamespace,
    DS_WECHAT_MINI_APP_ID: APP_ID,
    DS_WECHAT_MINI_APP_SECRET: "test-secret",
  };
  mockPhone("13800000000");
});
afterEach(() => {
  fixture.sqlite.close();
  vi.unstubAllGlobals();
});

function mockPhone(phone: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL) =>
      Response.json(
        url.pathname.includes("jscode2session")
          ? { openid: "openid-1" }
          : { phone_info: { purePhoneNumber: phone, countryCode: "86" } },
      ),
    ),
  );
}

describe("miniapp identity", () => {
  it("links a verified phone to an existing member and stores only the token hash", async () => {
    const result = await miniappVerify(env, "code", "phone-code");
    expect(result.profile.id).toBe("p1");
    expect(result.profile.nickname).toBe("P1");
    const persisted = fixture.sqlite
      .prepare("SELECT sessionToken FROM session")
      .get()?.sessionToken;
    expect(persisted).not.toBe(result.accessToken);
    expect(String(persisted)).toMatch(/^ds-miniapp:[a-f0-9]{64}$/);
    expect(
      (await miniappAccount(env.DB, `Bearer ${result.accessToken}`)).id,
    ).toBe("p1");
    expect((await miniappLogin(env, "code")).profile?.id).toBe("p1");
    await miniappLogout(env.DB, `Bearer ${result.accessToken}`);
    await expect(
      miniappAccount(env.DB, `Bearer ${result.accessToken}`),
    ).rejects.toThrow("重新登录");
  });

  it("creates a guest nickname and default avatar on a first phone login", async () => {
    mockPhone("13900000000");
    const result = await miniappVerify(env, "code", "phone-code");
    expect(result.profile.nickname).toMatch(/^游客\d{4}$/);
    const info = fixture.sqlite
      .prepare("SELECT nickname, avatar_url, phone, points FROM user_info WHERE id = ?")
      .get(result.profile.id) as {
      nickname: string;
      avatar_url: string | null;
      phone: string;
      points: number;
    };
    expect(info.nickname).toBe(result.profile.nickname);
    expect(info.avatar_url).toBeNull();
    expect(info.phone).toBe("13900000000");
    expect(info.points).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT userId FROM account WHERE providerAccountId='openid-1'")
        .get()?.userId,
    ).toBe(result.profile.id);
  });

  it("still accepts the nickname from older clients for a brand-new account", async () => {
    mockPhone("13700000000");
    const result = await miniappVerify(env, "code", "phone-code", "Player");
    expect(result.profile.nickname).toBe("Player");
  });

  it("logs into the member that owns the phone and merges an older bound account", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone=NULL, points=5, nickname='Guest' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','oauth','${MINIAPP_PROVIDER}','openid-1');
       INSERT INTO actives(id,creator_id) VALUES ('created-by-p2','p2'),('shared','p1');
       INSERT INTO active_registrations(id,active_id,user_id,is_watching,create_at)
       VALUES ('reg-created','created-by-p2','p2',0,0),
              ('reg-shared-p2','shared','p2',0,0),
              ('reg-shared-p1','shared','p1',0,0);
       INSERT INTO user_notifications(id,user_id,type,title,create_at)
       VALUES ('notif-p2','p2','ACTIVE_JOIN','x',0);
       INSERT INTO user_credentials(user_id,password_hash,salt,iterations,created_at,updated_at)
       VALUES ('p2','hash','salt',1,0,0);`,
    );
    const result = await miniappVerify(env, "code", "phone-code");
    expect(result.profile.id).toBe("p1");
    expect(result.profile.nickname).toBe("P1");
    expect(
      fixture.sqlite
        .prepare("SELECT userId FROM account WHERE providerAccountId='openid-1'")
        .get()?.userId,
    ).toBe("p1");
    expect(
      fixture.sqlite
        .prepare("SELECT points FROM user_info WHERE id='p1'")
        .get()?.points,
    ).toBe(5);
    expect(
      fixture.sqlite.prepare("SELECT id FROM user_info WHERE id='p2'").get(),
    ).toBeUndefined();
    expect(
      fixture.sqlite.prepare("SELECT name FROM user WHERE id='p2'").get()?.name,
    ).toBe("[merged]");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(1);
    // Player-organized actives follow the surviving account, including the
    // unique registration conflict on 'shared'.
    expect(
      fixture.sqlite
        .prepare("SELECT creator_id FROM actives WHERE id='created-by-p2'")
        .get()?.creator_id,
    ).toBe("p1");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM active_registrations WHERE id='reg-created'")
        .get()?.user_id,
    ).toBe("p1");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM active_registrations WHERE id='reg-shared-p1'")
        .get()?.user_id,
    ).toBe("p1");
    expect(
      fixture.sqlite
        .prepare("SELECT id FROM active_registrations WHERE id='reg-shared-p2'")
        .get(),
    ).toBeUndefined();
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM user_notifications WHERE id='notif-p2'")
        .get()?.user_id,
    ).toBe("p1");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM user_credentials WHERE user_id='p1'")
        .get()?.user_id,
    ).toBe("p1");
  });

  it("merges duplicate phone accounts into the strongest member", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000', points=3 WHERE id='p1';
       UPDATE user_info SET phone='13800000000', points=10 WHERE id='p2';
       UPDATE user SET role='staff' WHERE id='p2';`,
    );
    const result = await miniappVerify(env, "code", "phone-code");
    expect(result.profile.id).toBe("p2");
    expect(
      fixture.sqlite
        .prepare("SELECT points FROM user_info WHERE id='p2'")
        .get()?.points,
    ).toBe(13);
    expect(
      fixture.sqlite.prepare("SELECT id FROM user_info WHERE id='p1'").get(),
    ).toBeUndefined();
    expect(
      fixture.sqlite.prepare("SELECT role FROM user WHERE id='p2'").get()?.role,
    ).toBe("staff");
  });

  it("rejects a phone that only belongs to a disabled account", async () => {
    fixture.sqlite.exec("UPDATE user SET disabled=1 WHERE id='p1'");
    await expect(miniappVerify(env, "code", "phone-code")).rejects.toThrow(
      "停用",
    );
  });

  it("rejects a phone shared with a disabled admin account", async () => {
    fixture.sqlite.exec(
      `UPDATE user SET role='admin', disabled=1 WHERE id='p2';
       UPDATE user_info SET phone='13800000000', points=99 WHERE id='p2';`,
    );
    await expect(miniappVerify(env, "code", "phone-code")).rejects.toThrow(
      "停用",
    );
    expect(
      fixture.sqlite.prepare("SELECT role FROM user WHERE id='p1'").get()?.role,
    ).toBe("customer");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(1);
    expect(
      fixture.sqlite.prepare("SELECT id FROM user_info WHERE id='p2'").get(),
    ).toBeTruthy();
  });

  it("does not merge a bound WeChat account with a different phone", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13900000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','oauth','${MINIAPP_PROVIDER}','openid-1');`,
    );
    await expect(miniappVerify(env, "code", "phone-code")).rejects.toThrow(
      "其他手机号",
    );
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p2'")
        .get()?.phone,
    ).toBe("13900000000");
  });

  it("keeps a player seat when the target was only watching", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO actives(id,creator_id) VALUES ('watch-active','p1');
       INSERT INTO active_registrations(id,active_id,user_id,is_watching)
       VALUES ('reg-p1','watch-active','p1',1),('reg-p2','watch-active','p2',0);`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite
        .prepare(
          "SELECT is_watching FROM active_registrations WHERE active_id='watch-active' AND user_id='p1'",
        )
        .get()?.is_watching,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM active_registrations WHERE active_id='watch-active'",
        )
        .get()?.n,
    ).toBe(1);
  });

  it("does not double points when the same merge is retried", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000', points=7 WHERE id='p2';`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite
        .prepare("SELECT points FROM user_info WHERE id='p1'")
        .get()?.points,
    ).toBe(7);

    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite
        .prepare("SELECT points FROM user_info WHERE id='p1'")
        .get()?.points,
    ).toBe(7);
  });

  it("serializes concurrent merges of the same phone", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000', points=7 WHERE id='p2';`,
    );
    const results = await Promise.allSettled([
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(
      fixture.sqlite
        .prepare("SELECT points FROM user_info WHERE id='p1'")
        .get()?.points,
    ).toBe(7);
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(1);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_info WHERE phone='13800000000'")
        .get()?.n,
    ).toBe(1);

    // A retry after the losing request reloads the plan and succeeds.
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
  });

  it("does not let reverse concurrent merges disable both accounts", async () => {
    fixture.sqlite.exec(
      "UPDATE user_info SET phone='13800000000' WHERE id='p2'",
    );
    const results = await Promise.allSettled([
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
      mergeByPhone(env.DB, env.KV, "p2", "13800000000"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM user WHERE id IN ('p1','p2') AND disabled=0",
        )
        .get()?.n,
    ).toBe(1);
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM user WHERE id IN ('p1','p2') AND disabled=1 AND name='[merged]'",
        )
        .get()?.n,
    ).toBe(1);
  });

  it("prevents one unbound openid from being claimed by two accounts", async () => {
    fixture.sqlite.exec(
      "UPDATE user_info SET phone=NULL WHERE id IN ('p1','p2')",
    );
    const account = { provider: MINIAPP_PROVIDER, openid: "openid-claim" };
    const results = await Promise.allSettled([
      mergeByPhone(env.DB, env.KV, "p1", "13800000000", {
        bindAccount: account,
        claimPhone: "13800000000",
      }),
      mergeByPhone(env.DB, env.KV, "p2", "13900000000", {
        bindAccount: account,
        claimPhone: "13900000000",
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM account WHERE provider=? AND providerAccountId=?",
        )
        .get(account.provider, account.openid)?.n,
    ).toBe(1);
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM user_info WHERE id IN ('p1','p2') AND phone IS NOT NULL",
        )
        .get()?.n,
    ).toBe(1);
  });

  it("preserves target profile fields and moves badges/preferences atomically", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000', nickname='Target', avatar_url=NULL WHERE id='p1';
       UPDATE user_info SET phone='13800000000', nickname='Source', avatar_url='avatar-source',
         preferred_store_id='a', preferred_locale='ja' WHERE id='p2';
       INSERT INTO user_badges(id,user_id,badge_type,badge_rank,category,period_label,title,awarded_at)
       VALUES ('badge1','p2','daily_top3',1,'tournament','2026-12','Badge',0);
       INSERT INTO user_preferences(id,user_id,raw_text,rrule,categories,player_count,enabled)
       VALUES ('pref1','p2','raw','FREQ=DAILY','[]',4,1);`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    const info = fixture.sqlite
      .prepare(
        "SELECT nickname,avatar_url,preferred_store_id,preferred_locale FROM user_info WHERE id='p1'",
      )
      .get();
    expect(info?.nickname).toBe("Target");
    expect(info?.avatar_url).toBe("avatar-source");
    expect(info?.preferred_store_id).toBe("a");
    expect(info?.preferred_locale).toBe("ja");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM user_badges WHERE id='badge1'")
        .get()?.user_id,
    ).toBe("p1");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM user_preferences WHERE id='pref1'")
        .get()?.user_id,
    ).toBe("p1");
  });

  it("aborts the batch when the phone claim cannot set the verified number", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13900000000' WHERE id='p1';
       UPDATE user_info SET phone=NULL WHERE id='p2';`,
    );
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000", {
        claimPhone: "13800000000",
      }),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p1'")
        .get()?.phone,
    ).toBe("13900000000");
  });

  it("rejects a source whose phone changed after the plan was built", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000', points=7 WHERE id='p2';`,
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        "UPDATE user_info SET phone='13900000000' WHERE id='p2'",
      );
    });
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT points FROM user_info WHERE id='p1'")
        .get()?.points,
    ).toBe(0);
  });

  it("rejects an SMS source whose credential disappeared after the plan", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone=NULL WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        "DELETE FROM account WHERE provider='SMS' AND providerAccountId='13800000000'",
      );
    });
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
  });

  it("rejects an unbound WeChat guest that claims another phone mid-plan", async () => {
    fixture.sqlite.exec("UPDATE user_info SET phone=NULL WHERE id='p2'");
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        "UPDATE user_info SET phone='13900000000' WHERE id='p2'",
      );
    });
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000", {
        unboundSourceUserIds: ["p2"],
      }),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
  });

  it("rolls back a failed first registration so normal login cannot bypass it", async () => {
    mockPhone("13900000000");
    fixture.sqlite.exec(
      `CREATE TRIGGER fail_assert BEFORE INSERT ON account_merge_assertions
       BEGIN SELECT RAISE(ABORT, 'boom'); END;`,
    );
    await expect(miniappVerify(env, "code", "phone-code")).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_info WHERE phone='13900000000'")
        .get()?.n,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM account WHERE providerAccountId='openid-1'")
        .get()?.n,
    ).toBe(0);
    const login = await miniappLogin(env, "code");
    expect(login.accessToken).toBeNull();
    expect(login.profile).toBeNull();
  });

  it("commits only one concurrent first registration for a phone", async () => {
    mockPhone("13700000000");
    const results = await Promise.allSettled([
      miniappVerify(env, "code", "phone-code"),
      miniappVerify(env, "code", "phone-code"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_info WHERE phone='13700000000'")
        .get()?.n,
    ).toBe(1);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM account WHERE providerAccountId='openid-1'")
        .get()?.n,
    ).toBe(1);
  });

  it("does not issue a normal-login session when the linked merge fails", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','oauth','${MINIAPP_PROVIDER}','openid-1');
       CREATE TRIGGER fail_assert BEFORE INSERT ON account_merge_assertions
       BEGIN SELECT RAISE(ABORT, 'boom'); END;`,
    );
    const login = await miniappLogin(env, "code");
    expect(login.accessToken).toBeNull();
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
  });

  it("creates a missing target profile inside the SMS merge transaction", async () => {
    fixture.sqlite.exec(
      `DELETE FROM user_info WHERE id='p1';
       UPDATE user_info SET phone='13800000000', points=7 WHERE id='p2';`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    const info = fixture.sqlite
      .prepare("SELECT phone, points FROM user_info WHERE id='p1'")
      .get();
    expect(info?.phone).toBe("13800000000");
    expect(info?.points).toBe(7);
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(1);
  });

  it("claims the verified phone on an existing profile created before the merge", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone=NULL WHERE id='p1';
       UPDATE user_info SET phone='13800000000', points=7 WHERE id='p2';`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    const info = fixture.sqlite
      .prepare("SELECT phone, points FROM user_info WHERE id='p1'")
      .get();
    expect(info?.phone).toBe("13800000000");
    expect(info?.points).toBe(7);
  });

  it("preserves a card field edited after the plan and moves late registrations", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO user_business_card(id,wechat,create_at,update_at)
       VALUES ('p1','old',0,0),('p2','source',0,0);
       INSERT INTO actives(id,creator_id) VALUES ('late-active','p2');`,
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        `UPDATE user_business_card SET wechat='new' WHERE id='p1';
         INSERT INTO active_registrations(id,active_id,user_id,is_watching)
         VALUES ('late-reg','late-active','p2',0);`,
      );
    });
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite
        .prepare("SELECT wechat FROM user_business_card WHERE id='p1'")
        .get()?.wechat,
    ).toBe("new");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM active_registrations WHERE id='late-reg'")
        .get()?.user_id,
    ).toBe("p1");
  });

  it("merges three accounts without mahjong or business-card conflicts", async () => {
    fixture.sqlite.exec(
      `INSERT INTO "user"(id,name,role) VALUES ('p3','P3','customer');
       INSERT INTO user_info(id,uid,nickname,phone,points)
       VALUES ('p3','p3','P3','13800000000',0);
       UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO mahjong_registrations(id,user_id,phone,registered_at)
       VALUES ('mr-p2','p2','13800000000',0),('mr-p3','p3','13800000000',0);
       INSERT INTO user_business_card(id,wechat,create_at,update_at)
       VALUES ('p2','wx-p2',0,0),('p3','wx-p3',0,0);`,
    );
    const result = await mergeByPhone(
      env.DB,
      env.KV,
      "p1",
      "13800000000",
    );
    expect(result.merged).toBe(true);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM mahjong_registrations WHERE user_id='p1'")
        .get()?.n,
    ).toBe(1);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_business_card WHERE id='p1'")
        .get()?.n,
    ).toBe(1);
    expect(
      fixture.sqlite
        .prepare("SELECT wechat FROM user_business_card WHERE id='p1'")
        .get()?.wechat,
    ).toBe("wx-p2");
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user WHERE id IN ('p2','p3') AND disabled=1")
        .get()?.n,
    ).toBe(2);
  });

  it("rolls back the entire merge when a late statement fails", async () => {
    fixture.sqlite.exec(
      `INSERT INTO "user"(id,name,role) VALUES ('p3','P3','customer');
       INSERT INTO user_info(id,uid,nickname,phone,points)
       VALUES ('p3','p3','P3','13800000000',0);
       UPDATE user_info SET phone=NULL, points=5 WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','oauth','${MINIAPP_PROVIDER}','openid-1');
       INSERT INTO actives(id,creator_id) VALUES ('active-p2','p2');
       INSERT INTO user_notifications(id,user_id,type,title,create_at)
       VALUES ('notif-p2','p2','x','x',0);
       CREATE TRIGGER fail_merge BEFORE UPDATE ON user_notifications
       WHEN NEW.user_id='p1' BEGIN SELECT RAISE(ABORT, 'merge fail'); END;`,
    );
    await expect(miniappVerify(env, "code", "phone-code")).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT userId FROM account WHERE providerAccountId='openid-1'")
        .get()?.userId,
    ).toBe("p2");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
    expect(
      fixture.sqlite.prepare("SELECT id FROM user_info WHERE id='p2'").get(),
    ).toBeTruthy();
    expect(
      fixture.sqlite
        .prepare("SELECT creator_id FROM actives WHERE id='active-p2'")
        .get()?.creator_id,
    ).toBe("p2");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p3'")
        .get()?.disabled,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p3'")
        .get()?.phone,
    ).toBe("13800000000");
  });

  it("inherits the member role from an SMS-only account", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone=NULL WHERE id='p2';
       UPDATE user SET role='member' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite.prepare("SELECT role FROM user WHERE id='p1'").get()?.role,
    ).toBe("member");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(1);
  });

  it("rejects expired sessions and disabled members", async () => {
    const result = await miniappVerify(env, "code", "phone-code");
    fixture.sqlite.exec("UPDATE session SET expires=0");
    await expect(
      miniappAccount(env.DB, `Bearer ${result.accessToken}`),
    ).rejects.toThrow();
    fixture.sqlite.exec(
      "UPDATE session SET expires=9999999999999; UPDATE user SET disabled=1 WHERE id='p1'",
    );
    await expect(
      miniappAccount(env.DB, `Bearer ${result.accessToken}`),
    ).rejects.toThrow();
  });

  it("requires configuration and handles WeChat failure without issuing a session", async () => {
    await expect(
      miniappLogin({ ...env, DS_WECHAT_MINI_APP_SECRET: "" }, "code"),
    ).rejects.toThrow("未配置");
    vi.mocked(fetch).mockResolvedValue(Response.json({ errcode: 40029 }));
    await expect(miniappLogin(env, "code")).rejects.toThrow("微信验证失败");
    expect(
      fixture.sqlite.prepare("SELECT count(*) AS n FROM session").get()?.n,
    ).toBe(0);
  });
});
