import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  issueSession,
  miniappAccount,
  miniappLogin,
  miniappLogout,
  miniappVerify,
} from "@/server/services/miniappAuth";
import {
  grantAdminRole,
  setUserDisabled,
  setUserRole,
  updateUserProfileAtomic,
} from "@/server/services/privilege";
import {
  IdentityConflictError,
  mergeByPhone,
  mergeByUnionid,
} from "@/server/utils/phoneMerge";
import { currentAccount } from "@/server/utils/currentUser";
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
        .get(),
    ).toBeUndefined();
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM user_credentials WHERE user_id='p2'")
        .get(),
    ).toBeUndefined();
  });

  it("merges duplicate phone accounts into the strongest non-privileged member", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000', points=3 WHERE id='p1';
       UPDATE user_info SET phone='13800000000', points=10 WHERE id='p2';
       UPDATE user SET role='host' WHERE id='p2';`,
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
    ).toBe("host");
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

  it("preserves vouchers and mail on request_id conflicts", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000', points=1000 WHERE id IN ('p1','p2');
       INSERT INTO trpg_rewards(id,title,points,stock,active,revision,updated_at)
       VALUES ('r10','r10',10,5,1,1,0),('r20','r20',20,5,1,1,0),('r30','r30',30,5,1,1,0);
       INSERT INTO trpg_vouchers(id,user_id,reward_id,title,points,request_id,created_at,used_at)
       VALUES ('v1','p1','r10','Target',10,'req1',100,123),('v2','p2','r20','Source conflict',20,'req1',200,456),('v3','p2','r30','Source unique',30,'req2',300,NULL);
       INSERT INTO trpg_mail(id,user_id,kind,message,reply,replied_by,created_at,replied_at,request_id)
       VALUES ('m1','p1','wish','target','ok','admin',100,110,'mreq1'),('m2','p2','wish','source conflict','back','admin',200,210,'mreq1'),('m3','p2','suggestion','source unique',NULL,NULL,300,NULL,'mreq2');`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    const vouchers = fixture.sqlite
      .prepare(
        "SELECT id,user_id,request_id,used_at FROM trpg_vouchers ORDER BY id",
      )
      .all() as Array<{
      id: string;
      user_id: string;
      request_id: string;
      used_at: number | null;
    }>;
    expect(vouchers).toHaveLength(3);
    expect(vouchers.every((row) => row.user_id === "p1")).toBe(true);
    expect(vouchers.find((row) => row.id === "v1")?.request_id).toBe("req1");
    expect(vouchers.find((row) => row.id === "v1")?.used_at).toBe(123);
    expect(vouchers.find((row) => row.id === "v2")?.request_id).toBe(
      "req1:merged:v2",
    );
    expect(vouchers.find((row) => row.id === "v2")?.used_at).toBe(456);
    expect(vouchers.find((row) => row.id === "v3")?.request_id).toBe("req2");

    const mail = fixture.sqlite
      .prepare(
        "SELECT id,user_id,request_id,reply FROM trpg_mail ORDER BY id",
      )
      .all() as Array<{
      id: string;
      user_id: string;
      request_id: string;
      reply: string | null;
    }>;
    expect(mail).toHaveLength(3);
    expect(mail.every((row) => row.user_id === "p1")).toBe(true);
    expect(mail.find((row) => row.id === "m2")?.request_id).toBe(
      "mreq1:merged:m2",
    );
    expect(mail.find((row) => row.id === "m2")?.reply).toBe("back");
    expect(mail.find((row) => row.id === "m3")?.request_id).toBe("mreq2");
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

  it("does not pull in a stale SMS credential whose owner has another phone", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13900000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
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

  it("rejects an SMS source rebound to a different phone after the plan", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');`,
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

  it("rebinds the phone and SMS credential in one transaction", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13900000000' WHERE id='p1';
       UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p1','credentials','SMS','13900000000'),
              ('p2','credentials','SMS','13800000000');`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000", {
      rebindPhone: true,
      manageSmsAccount: true,
    });
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p1'")
        .get()?.phone,
    ).toBe("13800000000");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(1);
    const sms = fixture.sqlite
      .prepare(
        "SELECT providerAccountId FROM account WHERE userId='p1' AND provider='SMS'",
      )
      .all() as Array<{ providerAccountId: string }>;
    expect(sms.map((row) => row.providerAccountId)).toEqual(["13800000000"]);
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

  it("moves card/mahjong/password rows created after the plan", async () => {
    fixture.sqlite.exec(
      "UPDATE user_info SET phone='13800000000' WHERE id='p2'",
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        `INSERT INTO user_business_card(id,wechat,create_at,update_at)
         VALUES ('p2','late-card',0,0);
         INSERT INTO mahjong_registrations(id,user_id,phone,registered_at)
         VALUES ('late-mahjong','p2','13800000000',0);
         INSERT INTO user_credentials(user_id,password_hash,algorithm,salt,iterations,created_at,updated_at)
         VALUES ('p2','hash','scrypt','salt',1,0,0);`,
      );
    });
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite
        .prepare("SELECT wechat FROM user_business_card WHERE id='p1'")
        .get()?.wechat,
    ).toBe("late-card");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM mahjong_registrations WHERE id='late-mahjong'")
        .get()?.user_id,
    ).toBe("p1");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM user_credentials WHERE user_id='p1'")
        .get(),
    ).toBeUndefined();
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM user_credentials WHERE user_id='p2'")
        .get(),
    ).toBeUndefined();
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

  it("refuses to auto-promote a customer to staff/admin through a merge", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       UPDATE user SET role='staff' WHERE id='p2';`,
    );
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
    ).rejects.toThrow("高权限账号合并");
    expect(
      fixture.sqlite.prepare("SELECT role FROM user WHERE id='p1'").get()?.role,
    ).toBe("customer");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);

    fixture.sqlite.exec("UPDATE user SET role='admin' WHERE id='p2'");
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
    ).rejects.toThrow("高权限账号合并");
  });

  it("refuses automatic merges involving a privileged target", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       UPDATE user SET role='staff' WHERE id='p1';`,
    );
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
    ).rejects.toThrow("高权限账号合并");
    expect(
      fixture.sqlite.prepare("SELECT role FROM user WHERE id='p1'").get()?.role,
    ).toBe("staff");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
  });

  it("keeps the target password and removes the source credential", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO user_credentials(user_id,password_hash,algorithm,salt,iterations,created_at,updated_at)
       VALUES ('p1','target-hash','scrypt','salt',1,0,0),('p2','source-hash','scrypt','salt',1,0,0);`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite
        .prepare("SELECT password_hash FROM user_credentials WHERE user_id='p1'")
        .get()?.password_hash,
    ).toBe("target-hash");
    expect(
      fixture.sqlite
        .prepare("SELECT user_id FROM user_credentials WHERE user_id='p2'")
        .get(),
    ).toBeUndefined();
  });

  it("removes stale SMS credentials during a normal phone merge", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000'),
              ('p2','credentials','SMS','13900000000');`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    const sms = fixture.sqlite
      .prepare(
        "SELECT providerAccountId FROM account WHERE userId='p1' AND provider='SMS'",
      )
      .all() as Array<{ providerAccountId: string }>;
    expect(sms.map((row) => row.providerAccountId)).toEqual(["13800000000"]);
  });

  it("lets only one existing guest claim a phone concurrently", async () => {    fixture.sqlite.exec(
      "UPDATE user_info SET phone=NULL WHERE id IN ('p1','p2')",
    );
    const results = await Promise.allSettled([
      mergeByPhone(env.DB, env.KV, "p1", "13800000000", {
        claimPhone: "13800000000",
      }),
      mergeByPhone(env.DB, env.KV, "p2", "13800000000", {
        claimPhone: "13800000000",
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_info WHERE phone='13800000000'")
        .get()?.n,
    ).toBe(1);
  });

  it("grants admin from the whitelist but still refuses privileged source merges", async () => {
    const kvGet = env.KV.get as unknown as {
      mockImplementation: (
        fn: (key: string) => Promise<string | null>,
      ) => void;
    };
    kvGet.mockImplementation(async (key) =>
      key === "admin_phones" ? '["13800000000"]' : "wechat-token",
    );
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       UPDATE user SET role='staff' WHERE id='p2';`,
    );
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
    ).rejects.toThrow("高权限账号合并");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);

    fixture.sqlite.exec("UPDATE user SET role='customer' WHERE id='p2'");
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000"),
    ).rejects.toThrow("高权限账号合并");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);

    // With nothing to merge, the whitelist may grant admin, but old sessions,
    // passwords and OAuth bindings are revoked.
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='p2' WHERE id='p2';
       INSERT INTO session(sessionToken,userId,expires) VALUES ('target-session','p1',9999999999999);
       INSERT INTO user_credentials(user_id,password_hash,algorithm,salt,iterations,created_at,updated_at)
       VALUES ('p1','old-password','scrypt','salt',1,0,0);
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p1','oauth','wechat-open','p1-openid');`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite.prepare("SELECT role FROM user WHERE id='p1'").get()?.role,
    ).toBe("admin");
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM session WHERE userId='p1'")
        .get()?.n,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_credentials WHERE user_id='p1'")
        .get()?.n,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM account WHERE userId='p1' AND provider='wechat-open'",
        )
        .get()?.n,
    ).toBe(0);
  });

  it("moves UnionID claims when accounts merge", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO wechat_unionid_claims(unionid,user_id,updated_at)
       VALUES ('union-migrate','p2',0);`,
    );
    await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(
      fixture.sqlite
        .prepare(
          "SELECT user_id FROM wechat_unionid_claims WHERE unionid='union-migrate'",
        )
        .get()?.user_id,
    ).toBe("p1");
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM wechat_unionid_claims WHERE user_id='p2'",
        )
        .get()?.n,
    ).toBe(0);
  });

  it("unified admin elevation bumps auth_version and revokes old credentials", async () => {
    fixture.sqlite.exec(
      `INSERT INTO session(sessionToken,userId,expires,auth_version)
       VALUES ('old-session','p1',9999999999999,0);
       INSERT INTO user_credentials(user_id,password_hash,algorithm,salt,iterations,created_at,updated_at)
       VALUES ('p1','old-password','scrypt','salt',1,0,0);
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p1','oauth','wechat-open','p1-openid');`,
    );
    await grantAdminRole(env.DB, "p1", "13800000000");
    expect(
      fixture.sqlite.prepare("SELECT role,auth_version FROM user WHERE id='p1'").get(),
    ).toMatchObject({ role: "admin", auth_version: 1 });
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM session WHERE userId='p1'")
        .get()?.n,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_credentials WHERE user_id='p1'")
        .get()?.n,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM account WHERE userId='p1' AND provider='wechat-open'")
        .get()?.n,
    ).toBe(0);
    expect(
      await currentAccount(env.DB, {
        token: { sub: "p1", authVersion: 0 },
      }),
    ).toBeNull();
    expect(
      (await currentAccount(env.DB, {
        token: { sub: "p1", authVersion: 1 },
      }))?.role,
    ).toBe("admin");
  });

  it("does not issue a fast-path session when another account owns the phone at insert time", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p1','oauth','${MINIAPP_PROVIDER}','openid-race');`,
    );
    const session = await issueSession(
      env.DB,
      { id: "p1", nickname: "p1", phone: "13800000000" },
      {
        provider: MINIAPP_PROVIDER,
        openid: "openid-race",
        phone: "13800000000",
      },
    );
    expect(session).toBeNull();
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM session WHERE userId='p1'")
        .get()?.n,
    ).toBe(0);
  });

  it("refuses addAdminPhone elevation when the verified phone is not uniquely owned", async () => {
    await expect(
      grantAdminRole(env.DB, "p1", "13900000000"),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT role,auth_version FROM user WHERE id='p1'")
        .get(),
    ).toMatchObject({ role: "customer", auth_version: 0 });
  });

  it("role and status changes bump auth_version and revoke old sessions", async () => {
    fixture.sqlite.exec(
      `INSERT INTO session(sessionToken,userId,expires,auth_version)
       VALUES ('role-session','p1',9999999999999,0);
       INSERT INTO user_credentials(user_id,password_hash,algorithm,salt,iterations,created_at,updated_at)
       VALUES ('p1','old-password','scrypt','salt',1,0,0);
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p1','oauth','wechat-open','p1-openid');`,
    );
    await setUserRole(env.DB, "p1", "staff");
    expect(
      fixture.sqlite
        .prepare("SELECT role,auth_version FROM user WHERE id='p1'")
        .get(),
    ).toMatchObject({ role: "staff", auth_version: 1 });
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM session WHERE userId='p1'")
        .get()?.n,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM user_credentials WHERE user_id='p1'")
        .get()?.n,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM account WHERE userId='p1' AND provider='wechat-open'")
        .get()?.n,
    ).toBe(0);

    await setUserDisabled(env.DB, "p1", true);
    await setUserDisabled(env.DB, "p1", false);
    expect(
      fixture.sqlite
        .prepare("SELECT disabled,auth_version FROM user WHERE id='p1'")
        .get(),
    ).toMatchObject({ disabled: 0, auth_version: 3 });
    expect(
      await currentAccount(env.DB, {
        token: { sub: "p1", authVersion: 0 },
      }),
    ).toBeNull();
  });

  it("repeated whitelist admin logins do not bump version or revoke credentials", async () => {
    const kvGet = env.KV.get as unknown as {
      mockImplementation: (
        fn: (key: string) => Promise<string | null>,
      ) => void;
    };
    kvGet.mockImplementation(async (key) =>
      key === "admin_phones" ? '["13800000000"]' : "wechat-token",
    );
    fixture.sqlite.exec(
      "UPDATE user_info SET phone='13800000000' WHERE id='p1'",
    );
    const bind = { provider: "wechat-miniapp:wx2dea4e74c1ecc1c5", openid: "admin-openid" };
    const firstAdmin = await mergeByPhone(env.DB, env.KV, "p1", "13800000000", {
      bindAccount: bind,
    });
    expect(firstAdmin.promotedVersion).toBe(1);
    expect(
      fixture.sqlite.prepare("SELECT role,auth_version FROM user WHERE id='p1'").get(),
    ).toMatchObject({ role: "admin", auth_version: 1 });
    fixture.sqlite.exec(
      "INSERT INTO session(sessionToken,userId,expires,auth_version) VALUES ('admin-session','p1',9999999999999,1)",
    );
    const secondAdmin = await mergeByPhone(env.DB, env.KV, "p1", "13800000000", {
      bindAccount: bind,
    });
    expect(secondAdmin.promotedVersion).toBeUndefined();
    expect(
      fixture.sqlite.prepare("SELECT role,auth_version FROM user WHERE id='p1'").get(),
    ).toMatchObject({ role: "admin", auth_version: 1 });
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM session WHERE userId='p1'")
        .get()?.n,
    ).toBe(1);
    expect(
      fixture.sqlite
        .prepare(
          "SELECT count(*) AS n FROM account WHERE userId='p1' AND provider=?",
        )
        .get(bind.provider)?.n,
    ).toBe(1);
  });

  it("does not attribute an external admin promotion to the current merge", async () => {
    const kvGet = env.KV.get as unknown as {
      mockImplementation: (
        fn: (key: string) => Promise<string | null>,
      ) => void;
    };
    kvGet.mockImplementation(async (key) =>
      key === "admin_phones" ? '["13800000000"]' : "wechat-token",
    );
    fixture.sqlite.exec(
      "UPDATE user_info SET phone='13800000000' WHERE id='p1'",
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        "UPDATE user SET role='admin', auth_version=1 WHERE id='p1'",
      );
    });
    const result = await mergeByPhone(env.DB, env.KV, "p1", "13800000000");
    expect(result.promotedVersion).toBeUndefined();
    expect(
      fixture.sqlite
        .prepare("SELECT role,auth_version FROM user WHERE id='p1'")
        .get(),
    ).toMatchObject({ role: "admin", auth_version: 1 });
  });

  it("rejects a merge when an external change advanced the auth version before the batch", async () => {
    const kvGet = env.KV.get as unknown as {
      mockImplementation: (
        fn: (key: string) => Promise<string | null>,
      ) => void;
    };
    kvGet.mockImplementation(async (key) =>
      key === "admin_phones" ? '["13800000000"]' : "wechat-token",
    );
    fixture.sqlite.exec(
      "UPDATE user_info SET phone='13800000000' WHERE id='p1'",
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        "UPDATE user SET role='member', auth_version=1 WHERE id='p1'",
      );
    });
    await expect(
      mergeByPhone(env.DB, env.KV, "p1", "13800000000", {
        expectedAuthVersion: 0,
      }),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT role,auth_version FROM user WHERE id='p1'")
        .get(),
    ).toMatchObject({ role: "member", auth_version: 1 });
  });

  it("profile edits assert the authenticated actor version in the write batch", async () => {
    await expect(
      updateUserProfileAtomic(fixture.db, {
        actorId: "admin",
        actorRole: "admin",
        actorVersion: 1,
        targetId: "p2",
        targetRole: "customer",
        targetVersion: 0,
        name: "Changed",
      }),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT name FROM user WHERE id='p2'")
        .get()?.name,
    ).toBe("P2");
    await updateUserProfileAtomic(fixture.db, {
      actorId: "admin",
      actorRole: "admin",
      actorVersion: 0,
      targetId: "p2",
      targetRole: "customer",
      targetVersion: 0,
      name: "Changed",
      nickname: "ChangedNick",
    });
    expect(
      fixture.sqlite
        .prepare("SELECT name FROM user WHERE id='p2'")
        .get()?.name,
    ).toBe("Changed");
  });

  it("creates a minimal target profile for first cross-channel UnionID login", async () => {
    fixture.sqlite.exec(
      `DELETE FROM user_info WHERE id='p1';
       UPDATE user_info SET phone=NULL WHERE id='p2';
       INSERT INTO wechat_unionid_claims(unionid,user_id,updated_at)
       VALUES ('union-cross','p2',0);`,
    );
    const result = await mergeByUnionid(env.DB, env.KV, "p1", "union-cross");
    expect(result.merged).toBe(true);
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p1'")
        .get(),
    ).toBeTruthy();
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(1);
  });

  it("migrates the unique source phone and SMS credential on a UnionID merge", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone=NULL WHERE id='p1';
       UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');
       INSERT INTO wechat_unionid_claims(unionid,user_id,updated_at)
       VALUES ('union-phone','p2',0);`,
    );
    await mergeByUnionid(env.DB, env.KV, "p1", "union-phone");
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p1'")
        .get()?.phone,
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
        .prepare("SELECT count(*) AS n FROM user_info WHERE phone='13800000000'")
        .get()?.n,
    ).toBe(1);
  });

  it("rejects a UnionID merge with conflicting source phones or SMS", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone='13900000000' WHERE id='p1';
       UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO account(userId,type,provider,providerAccountId)
       VALUES ('p2','credentials','SMS','13800000000');
       INSERT INTO wechat_unionid_claims(unionid,user_id,updated_at)
       VALUES ('union-conflict','p2',0);`,
    );
    await expect(
      mergeByUnionid(env.DB, env.KV, "p1", "union-conflict"),
    ).rejects.toThrow("手机号冲突");
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p1'")
        .get()?.phone,
    ).toBe("13900000000");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
  });

  it("rejects a UnionID merge when the source phone changes after the plan", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone=NULL WHERE id='p1';
       UPDATE user_info SET phone='13800000000' WHERE id='p2';
       INSERT INTO wechat_unionid_claims(unionid,user_id,updated_at)
       VALUES ('union-move','p2',0);`,
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        "UPDATE user_info SET phone='13700000000' WHERE id='p2'",
      );
    });
    await expect(
      mergeByUnionid(env.DB, env.KV, "p1", "union-move"),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p1'")
        .get()?.phone,
    ).toBeNull();
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p2'")
        .get()?.phone,
    ).toBe("13700000000");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare(
          "SELECT user_id FROM wechat_unionid_claims WHERE unionid='union-move'",
        )
        .get()?.user_id,
    ).toBe("p2");
  });

  it("rejects a UnionID merge when a source profile is created after the plan", async () => {
    fixture.sqlite.exec(
      `UPDATE user_info SET phone=NULL WHERE id='p1';
       DELETE FROM user_info WHERE id='p2';
       INSERT INTO wechat_unionid_claims(unionid,user_id,updated_at)
       VALUES ('union-missing','p2',0);`,
    );
    fixture.setBeforeBatch(() => {
      fixture.sqlite.exec(
        `INSERT INTO user_info(id,uid,nickname,phone,points)
         VALUES ('p2','p2','P2','13800000000',0)`,
      );
    });
    await expect(
      mergeByUnionid(env.DB, env.KV, "p1", "union-missing"),
    ).rejects.toThrow();
    expect(
      fixture.sqlite
        .prepare("SELECT phone FROM user_info WHERE id='p2'")
        .get()?.phone,
    ).toBe("13800000000");
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
  });

  it("does not overwrite a concurrently created UnionID claim", async () => {
    const results = await Promise.allSettled([
      mergeByUnionid(env.DB, env.KV, "p1", "union-race"),
      mergeByUnionid(env.DB, env.KV, "p2", "union-race"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(IdentityConflictError);
    expect(
      ["p1", "p2"].includes(
        fixture.sqlite
          .prepare(
            "SELECT user_id FROM wechat_unionid_claims WHERE unionid='union-race'",
          )
          .get()?.user_id as string,
      ),
    ).toBe(true);
  });

  it("uses the D1 UnionID claim, not the legacy KV cache, as merge evidence", async () => {
    fixture.sqlite.exec(
      "UPDATE user_info SET phone=NULL WHERE id IN ('p1','p2')",
    );
    const kvGet = env.KV.get as unknown as {
      mockImplementation: (
        fn: (key: string) => Promise<string | null>,
      ) => void;
    };
    kvGet.mockImplementation(async (key) =>
      key.startsWith("unionid:") ? "p2" : "wechat-token",
    );

    // Legacy KV points to p2, but no D1 claim exists: no automatic merge.
    const first = await mergeByUnionid(env.DB, env.KV, "p1", "union-1");
    expect(first.merged).toBe(false);
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p2'")
        .get()?.disabled,
    ).toBe(0);
    expect(
      fixture.sqlite
        .prepare(
          "SELECT user_id FROM wechat_unionid_claims WHERE unionid='union-1'",
        )
        .get()?.user_id,
    ).toBe("p1");

    // p2 now logs in with the same UnionID: the D1 claim identifies p1.
    const second = await mergeByUnionid(env.DB, env.KV, "p2", "union-1");
    expect(second.merged).toBe(true);
    expect(
      fixture.sqlite
        .prepare("SELECT disabled FROM user WHERE id='p1'")
        .get()?.disabled,
    ).toBe(1);
    expect(
      fixture.sqlite
        .prepare(
          "SELECT user_id FROM wechat_unionid_claims WHERE unionid='union-1'",
        )
        .get()?.user_id,
    ).toBe("p2");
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
