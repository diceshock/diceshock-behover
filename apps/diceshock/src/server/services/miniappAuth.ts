import dbFactory, { accounts, sessions, userInfoTable, users } from "@lib/db";
import { and, eq, gt } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { nanoid } from "nanoid";
import { customAlphabet } from "nanoid/non-secure";
import { subject, verifiedPhone } from "../providers/wechatMiniapp";
import { mergeByPhone, mergeUserInto } from "../utils/phoneMerge";

type Env = Pick<
  Cloudflare.Env,
  "DB" | "KV" | "DS_WECHAT_MINI_APP_ID" | "DS_WECHAT_MINI_APP_SECRET"
>;
type Account = { id: string; nickname: string; phone: string | null };

const tokenPrefix = "dsmini_";
const storedPrefix = "ds-miniapp:";
const guestSuffix = customAlphabet("0123456789", 4);
const genGuestNickname = () => `游客${guestSuffix()}`;
const ROLE_RANK: Record<string, number> = {
  admin: 5,
  staff: 4,
  host: 3,
  member: 2,
  customer: 1,
};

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
      (ROLE_RANK[b.role] ?? 0) - (ROLE_RANK[a.role] ?? 0) ||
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

async function issueSession(db: Env["DB"], account: Account) {
  const token = tokenPrefix + crypto.randomUUID() + crypto.randomUUID();
  await dbFactory(db)
    .insert(sessions)
    .values({
      sessionToken: await tokenKey(token),
      userId: account.id,
      expires: new Date(Date.now() + 7 * 86400000),
    });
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
  return account?.phone
    ? issueSession(env.DB, account)
    : { accessToken: null, profile: null };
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
  // a guest created before the member record existed). The verified phone is
  // the identity that wins; the old account is merged instead of rejected.
  const linked = await d
    .select({ id: users.id, role: users.role, disabled: users.disabled })
    .from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .where(
      and(
        eq(accounts.provider, provider),
        eq(accounts.providerAccountId, openid),
      ),
    )
    .get();
  if (linked?.disabled)
    throw new HTTPException(403, { message: "账号已停用，请联系店员" });

  const phoneMembers = await d
    .select({
      id: users.id,
      role: users.role,
      points: userInfoTable.points,
      createdAt: userInfoTable.create_at,
    })
    .from(userInfoTable)
    .innerJoin(users, eq(users.id, userInfoTable.id))
    .where(and(eq(userInfoTable.phone, phone), eq(users.disabled, false)))
    .all();

  // A phone that only belongs to disabled accounts must not be reused.
  const disabledPhone =
    phoneMembers.length === 0
      ? await d
          .select({ id: userInfoTable.id })
          .from(userInfoTable)
          .innerJoin(users, eq(users.id, userInfoTable.id))
          .where(and(eq(userInfoTable.phone, phone), eq(users.disabled, true)))
          .get()
      : undefined;
  if (disabledPhone)
    throw new HTTPException(403, { message: "账号已停用，请联系店员" });

  let targetId: string;
  if (phoneMembers.length > 0) {
    targetId = pickPhoneMember(phoneMembers).id;
    if (linked && linked.id !== targetId)
      await mergeUserInto(env.DB, targetId, linked.id);
    await mergeByPhone(env.DB, env.KV, targetId, phone);
  } else if (linked) {
    targetId = linked.id;
    await d
      .update(userInfoTable)
      .set({ phone })
      .where(eq(userInfoTable.id, targetId));
    await mergeByPhone(env.DB, env.KV, targetId, phone);
  } else {
    targetId = crypto.randomUUID();
    const guest = nickname?.trim() || genGuestNickname();
    // Keep the guest account, its profile and the WeChat link atomic.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO "user"(id,name,role,disabled) VALUES (?,?, 'customer',0)`,
      ).bind(targetId, guest),
      env.DB.prepare(
        `INSERT INTO user_info(id,uid,nickname,phone,points,create_at)
         VALUES (?,?,?,?,0,?)`,
      ).bind(targetId, nanoid(), guest, phone, Date.now()),
      env.DB.prepare(
        `INSERT INTO account("userId",type,provider,"providerAccountId")
         VALUES (?, 'oauth', ?, ?)`,
      ).bind(targetId, provider, openid),
    ]);
    await mergeByPhone(env.DB, env.KV, targetId, phone);
  }

  // Merge helpers move accounts, but bind the openid defensively in case the
  // identity was not linked yet (first login for an existing member).
  const bound = await d
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(
      and(
        eq(accounts.provider, provider),
        eq(accounts.providerAccountId, openid),
      ),
    )
    .get();
  if (!bound) {
    await d.insert(accounts).values({
      userId: targetId,
      type: "oauth",
      provider,
      providerAccountId: openid,
    });
  } else if (bound.userId !== targetId) {
    await d
      .update(accounts)
      .set({ userId: targetId })
      .where(
        and(
          eq(accounts.provider, provider),
          eq(accounts.providerAccountId, openid),
        ),
      );
  }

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

  return issueSession(env.DB, {
    id: targetId,
    nickname: finalNickname,
    phone,
  });
}

export async function miniappAccount(db: Env["DB"], authorization?: string) {
  const token = bearer(authorization);
  if (!token) throw new HTTPException(401, { message: "请先微信登录" });
  const account = await dbFactory(db)
    .select(accountFields)
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(userInfoTable, eq(userInfoTable.id, users.id))
    .where(
      and(
        eq(sessions.sessionToken, await tokenKey(token)),
        gt(sessions.expires, new Date()),
        eq(users.disabled, false),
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
