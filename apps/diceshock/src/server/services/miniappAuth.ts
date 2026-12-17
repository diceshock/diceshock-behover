import dbFactory, { accounts, sessions, userInfoTable, users } from "@lib/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { nanoid } from "nanoid";
import { customAlphabet } from "nanoid/non-secure";
import { subject, verifiedPhone } from "../providers/wechatMiniapp";
import { mergeByPhone } from "../utils/phoneMerge";
import { rolePriority } from "../utils/rolePriority";

type Env = Pick<
  Cloudflare.Env,
  "DB" | "KV" | "DS_WECHAT_MINI_APP_ID" | "DS_WECHAT_MINI_APP_SECRET"
>;
type Account = {
  id: string;
  nickname: string;
  phone: string | null;
  authVersion?: number;
  role?: string;
  sessionToken?: string;
};

const tokenPrefix = "dsmini_";
const storedPrefix = "ds-miniapp:";
const guestSuffix = customAlphabet("0123456789", 4);
const genGuestNickname = () => `游客${guestSuffix()}`;

type PhoneMember = {
  id: string;
  role: string;
  points: number | null;
  createdAt: Date | null;
};

/**
 * Pick the account that survives a phone merge: strongest role, then most
 * points, then the oldest account.
 */
function pickPhoneMember(members: PhoneMember[]): PhoneMember {
  return [...members].sort(
    (a, b) =>
      rolePriority(b.role) - rolePriority(a.role) ||
      (b.points ?? 0) - (a.points ?? 0) ||
      (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0),
  )[0];
}

const bearer = (authorization?: string) =>
  authorization?.match(/^Bearer (dsmini_[\da-f-]{72})$/i)?.[1];

async function tokenKey(token: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return (
    storedPrefix +
    Array.from(new Uint8Array(bytes), (value) =>
      value.toString(16).padStart(2, "0"),
    ).join("")
  );
}

const accountFields = {
  id: users.id,
  nickname: userInfoTable.nickname,
  phone: userInfoTable.phone,
  authVersion: users.auth_version,
  role: users.role,
};
const lookupAccount = (db: Env["DB"], provider: string, openid: string) =>
  dbFactory(db)
    .select(accountFields)
    .from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .innerJoin(userInfoTable, eq(userInfoTable.id, users.id))
    .where(
      and(
        eq(accounts.provider, provider),
        eq(accounts.providerAccountId, openid),
        eq(users.disabled, false),
      ),
    )
    .get();

export async function issueSession(
  db: Env["DB"],
  account: Account,
  identity: { provider: string; openid: string; phone: string },
) {
  const token = tokenPrefix + crypto.randomUUID() + crypto.randomUUID();
  const sessionToken = await tokenKey(token);
  const expiresAt = Date.now() + 7 * 86400000;
  // Conditional INSERT: the session is only created if the openid, phone,
  // user binding, enabled flag and auth_version still hold at insert time.
  const result = await db
    .prepare(
      `INSERT INTO session(sessionToken,userId,expires,auth_version)
       SELECT ?, u.id, ?, u.auth_version
       FROM account a
       JOIN "user" u ON u.id = a.userId
       JOIN user_info i ON i.id = u.id
       WHERE a.provider = ? AND a.providerAccountId = ?
         AND a.userId = ? AND u.disabled = 0 AND i.phone = ?
         AND NOT EXISTS (
           SELECT 1 FROM user_info o JOIN "user" ou ON ou.id = o.id
           WHERE o.phone = i.phone AND o.id <> u.id AND ou.disabled = 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM account sa JOIN "user" su ON su.id = sa.userId
           WHERE sa.provider = 'SMS' AND sa.providerAccountId = i.phone
             AND sa.userId <> u.id AND su.disabled = 0
         )`,
    )
    .bind(
      sessionToken,
      expiresAt,
      identity.provider,
      identity.openid,
      account.id,
      identity.phone,
    )
    .run();
  if ((result.meta?.changes ?? 0) !== 1) return null;
  return {
    accessToken: token,
    profile: {
      id: account.id,
      nickname: account.nickname,
      phoneVerified: Boolean(account.phone),
    },
  };
}

export async function miniappLogin(env: Env, code: string) {
  const { provider, openid } = await subject(env, code);
  const account = await lookupAccount(env.DB, provider, openid);
  if (!account?.phone) return { accessToken: null, profile: null };

  // Fast path: no other phone/SMS holder and no admin-phone promotion. This
  // avoids opening a merge batch on the common returning-user login.
  const d = dbFactory(env.DB);
  const otherPhone = await d
    .select({ id: users.id })
    .from(userInfoTable)
    .innerJoin(users, eq(users.id, userInfoTable.id))
    .where(
      and(
        eq(userInfoTable.phone, account.phone),
        sql`${users.id} <> ${account.id}`,
        eq(users.disabled, false),
      ),
    )
    .get();
  const otherSms = await d
    .select({ id: accounts.userId })
    .from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .where(
      and(
        eq(accounts.provider, "SMS"),
        eq(accounts.providerAccountId, account.phone),
        sql`${accounts.userId} <> ${account.id}`,
        eq(users.disabled, false),
      ),
    )
    .get();
  const adminPhonesRaw = await env.KV.get("admin_phones");
  let adminPhone = false;
  try {
    const adminPhones = adminPhonesRaw
      ? (JSON.parse(adminPhonesRaw) as unknown)
      : [];
    adminPhone =
      Array.isArray(adminPhones) && adminPhones.includes(account.phone);
  } catch {
    adminPhone = false;
  }
  if (!otherPhone && !otherSms && !adminPhone) {
    const session = await issueSession(env.DB, account, {
      provider,
      openid,
      phone: account.phone,
    });
    return session ?? { accessToken: null, profile: null };
  }

  try {
    // A phone-verified account must not issue a session while a pending merge
    // is unresolved. The merge is idempotent when there is nothing to do.
    await mergeByPhone(env.DB, env.KV, account.id, account.phone);
  } catch {
    return { accessToken: null, profile: null };
  }
  const fresh = await lookupAccount(env.DB, provider, openid);
  if (!fresh?.phone) return { accessToken: null, profile: null };
  const session = await issueSession(env.DB, fresh, {
    provider,
    openid,
    phone: fresh.phone,
  });
  return session ?? { accessToken: null, profile: null };
}

export async function miniappVerify(
  env: Env,
  code: string,
  phoneCode: string,
  nickname?: string,
) {
  const [{ provider, openid }, phone] = await Promise.all([
    subject(env, code),
    verifiedPhone(env, phoneCode),
  ]);
  const d = dbFactory(env.DB);

  // The WeChat identity may already be bound to another account (for example
  // a guest created before the member record existed). A bound account with a
  // different phone must not silently absorb the verified phone's assets;
  // only unbound guests or the same phone may merge automatically.
  const linked = await d
    .select({
      id: users.id,
      role: users.role,
      disabled: users.disabled,
      phone: userInfoTable.phone,
    })
    .from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .innerJoin(userInfoTable, eq(userInfoTable.id, users.id))
    .where(
      and(
        eq(accounts.provider, provider),
        eq(accounts.providerAccountId, openid),
      ),
    )
    .get();
  if (linked?.disabled)
    throw new HTTPException(403, { message: "账号已停用，请联系店员" });
  if (linked?.phone && linked.phone !== phone)
    throw new HTTPException(409, {
      message: "该微信已绑定其他手机号，请先在后台换绑或联系店员",
    });

  // Any disabled account sharing the phone blocks the merge: otherwise a
  // normal customer could inherit a disabled admin/staff role during merge.
  // Accounts already marked as a merged source ([merged] customer) are the
  // expected result of a concurrent merge and must not lock the phone.
  const phoneMembers = await d
    .select({
      id: users.id,
      name: users.name,
      role: users.role,
      disabled: users.disabled,
      points: userInfoTable.points,
      createdAt: userInfoTable.create_at,
    })
    .from(userInfoTable)
    .innerJoin(users, eq(users.id, userInfoTable.id))
    .where(eq(userInfoTable.phone, phone))
    .all();
  const blockingDisabled = phoneMembers.some(
    (member) =>
      member.disabled &&
      !(member.name === "[merged]" && member.role === "customer"),
  );
  if (blockingDisabled)
    throw new HTTPException(403, { message: "账号已停用，请联系店员" });
  const enabledPhoneMembers = phoneMembers.filter((member) => !member.disabled);

  let targetId: string;
  let extraSourceUserIds: string[] = [];
  const unboundSourceUserIds: string[] = [];
  let claimPhone: string | undefined;
  let createTarget: { name: string; uid: string; now: Date } | undefined;

  if (enabledPhoneMembers.length > 0) {
    targetId = pickPhoneMember(enabledPhoneMembers).id;
    extraSourceUserIds = enabledPhoneMembers
      .map((member) => member.id)
      .filter((id) => id !== targetId);
    if (linked && linked.id !== targetId) {
      if (linked.phone === phone) extraSourceUserIds.push(linked.id);
      else unboundSourceUserIds.push(linked.id);
    }
  } else if (linked) {
    targetId = linked.id;
    // An unbound WeChat guest can claim the verified phone. Different bound
    // phones were rejected above and must go through manual re-binding.
    claimPhone = phone;
  } else {
    targetId = crypto.randomUUID();
    const guest = nickname?.trim() || genGuestNickname();
    // The user, profile and WeChat link are created in the same transaction
    // as the merge plan below, so a failed merge leaves no usable account.
    createTarget = { name: guest, uid: nanoid(), now: new Date() };
  }

  // One merge plan for the linked WeChat account, every other phone member,
  // role resolution, phone claim and openid binding — committed atomically.
  try {
    await mergeByPhone(env.DB, env.KV, targetId, phone, {
      extraSourceUserIds: [...new Set(extraSourceUserIds)],
      unboundSourceUserIds: [...new Set(unboundSourceUserIds)],
      bindAccount: { provider, openid },
      claimPhone,
      createTarget,
    });
  } catch (error) {
    if (String(error).includes("高权限账号合并"))
      throw new HTTPException(403, {
        message: "高权限账号合并需管理员确认",
      });
    // A transaction assertion failed (target/source already changed, the
    // openid was claimed by someone else, or the phone claim lost a race).
    // The whole batch rolled back; the next login re-reads and rebuilds the
    // plan instead of issuing a session for a half-merged identity.
    if (
      String(error).includes("account_merge_assertions") ||
      String(error).includes("CHECK constraint failed") ||
      String(error).includes("目标账号已停用") ||
      String(error).includes("停用账号不能参与") ||
      String(error).includes("待合并账号不存在")
    ) {
      throw new HTTPException(409, {
        message: "登录状态已变化，请重试",
      });
    }
    throw error;
  }

  const targetUser = await d
    .select({ disabled: users.disabled })
    .from(users)
    .where(eq(users.id, targetId))
    .get();
  if (!targetUser || targetUser.disabled)
    throw new HTTPException(403, { message: "账号已停用，请联系店员" });

  // The batch already asserted this; re-read before issuing a token so a
  // stale plan can never bind a different openid/phone to the session.
  const [boundAccount, finalInfo] = await Promise.all([
    d
      .select({ userId: accounts.userId })
      .from(accounts)
      .where(
        and(
          eq(accounts.provider, provider),
          eq(accounts.providerAccountId, openid),
        ),
      )
      .get(),
    d.query.userInfoTable.findFirst({
      where: (ui, { eq }) => eq(ui.id, targetId),
      columns: { phone: true },
    }),
  ]);
  if (
    !boundAccount ||
    boundAccount.userId !== targetId ||
    finalInfo?.phone !== phone
  )
    throw new HTTPException(409, { message: "登录状态已变化，请重试" });

  const info = await d.query.userInfoTable.findFirst({
    where: (ui, { eq }) => eq(ui.id, targetId),
    columns: { nickname: true },
  });
  if (!info) throw new HTTPException(409, { message: "登录失败，请重试" });
  let finalNickname = info.nickname?.trim();
  if (!finalNickname) {
    finalNickname = genGuestNickname();
    await d
      .update(userInfoTable)
      .set({ nickname: finalNickname })
      .where(eq(userInfoTable.id, targetId));
  }

  const session = await issueSession(
    env.DB,
    {
      id: targetId,
      nickname: finalNickname,
      phone,
    },
    { provider, openid, phone },
  );
  if (!session)
    throw new HTTPException(409, { message: "登录状态已变化，请重试" });
  return session;
}

export async function miniappAccount(db: Env["DB"], authorization?: string) {
  const token = bearer(authorization);
  if (!token) throw new HTTPException(401, { message: "请先微信登录" });
  const account = await dbFactory(db)
    .select({
      ...accountFields,
      sessionToken: sessions.sessionToken,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(userInfoTable, eq(userInfoTable.id, users.id))
    .where(
      and(
        eq(sessions.sessionToken, await tokenKey(token)),
        gt(sessions.expires, new Date()),
        eq(users.disabled, false),
        sql`${sessions.auth_version} = ${users.auth_version}`,
      ),
    )
    .get();
  if (!account?.phone)
    throw new HTTPException(401, { message: "请重新登录并验证手机号" });
  return account;
}

export async function miniappLogout(db: Env["DB"], authorization?: string) {
  const token = bearer(authorization);
  if (token)
    await dbFactory(db)
      .delete(sessions)
      .where(eq(sessions.sessionToken, await tokenKey(token)));
}
