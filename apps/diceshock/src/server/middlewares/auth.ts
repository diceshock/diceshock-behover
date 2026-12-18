import Credentials from "@auth/core/providers/credentials";
import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { type AuthConfig, getAuthUser, initAuthConfig } from "@hono/auth-js";
import db, {
  accounts,
  drizzle,
  type UserRole,
  userCredentialsTable,
  userInfoTable,
  users,
} from "@lib/db";
import { sql } from "drizzle-orm";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { createSelectSchema } from "drizzle-zod";
import type { Context } from "hono";
import { nanoid } from "nanoid/non-secure";
import { z } from "zod/v4";
import { DASH_ROLES } from "@/shared/constants";
import type { HonoCtxEnv } from "@/shared/types";
import type { WechatUserInfoResponse } from "@/types/wechat";
import { FACTORY } from "../factory";
import { WechatMP, WechatMPSilent, WechatOpen } from "../providers/wechat";
import {
  enqueueOAuthCleanup,
  processOAuthCleanupCursor,
  processPendingOAuthCleanups,
} from "../services/oauthCleanup";
import { consumeSmsCode } from "../services/smsCode";
import { injectCrossDataToCtx } from "../utils";
import { genNickname } from "../utils/auth";
import { captchaEnabled, verifyCaptchaToken } from "../utils/captcha";
import { verifyPassword } from "../utils/password";
import { mergeByPhone, mergeByUnionid } from "../utils/phoneMerge";

declare module "@auth/core/types" {
  interface User {
    role?: string;
  }
}

const oauthLinkAssertions = sqliteTable("account_merge_assertions", {
  ok: integer("ok").notNull(),
});

export const userInfoZ = createSelectSchema(userInfoTable)
  .omit({
    id: true,
    create_at: true,
  })
  .partial({
    points: true,
    avatar_url: true,
    preferred_store_id: true,
    preferred_locale: true,
  });

export type UserInfo = z.infer<typeof userInfoZ>;

/**
 * Validate an existing SMS identity at the authentication entry point.
 * A historical SMS credential is only accepted when the user is enabled and
 * its current profile is either unbound or bound to the same phone.
 */
export async function resolveSmsExistingLogin(
  env: Pick<HonoCtxEnv["Bindings"], "DB" | "KV">,
  phone: string,
): Promise<{
  id: string;
  name: string;
  phone: string;
  authVersion: number;
} | null> {
  const tdb = db(env.DB);
  const existingAccount = await tdb.query.accounts.findFirst({
    where: (acc, { eq, and }) =>
      and(eq(acc.provider, "SMS"), eq(acc.providerAccountId, phone)),
  });
  if (!existingAccount) return null;

  const existingUser = await tdb.query.users.findFirst({
    where: (user, { eq }) => eq(user.id, existingAccount.userId),
  });
  if (!existingUser || existingUser.disabled) return null;

  const existingUserInfo = await tdb.query.userInfoTable.findFirst({
    where: (info, { eq }) => eq(info.id, existingAccount.userId),
  });
  if (existingUserInfo?.phone && existingUserInfo.phone !== phone) return null;

  let authVersion = existingUser.auth_version;
  try {
    const mergeResult = await mergeByPhone(
      env.DB,
      env.KV,
      existingUser.id,
      phone,
      {
        manageSmsAccount: true,
        requireExistingSmsAccount: true,
        expectedAuthVersion: existingUser.auth_version,
      },
    );
    authVersion = mergeResult.promotedVersion ?? existingUser.auth_version;
  } catch (error) {
    console.error("[sms-login] merge rejected", error);
    return null;
  }
  return {
    id: existingUser.id,
    name: existingUser.name || genNickname(),
    phone,
    authVersion,
  };
}
type ProviderAccountLookup = { provider: string; providerAccountId: string };

export const SMS_AUTH_PROVIDER_ID = "sms";
const smsCredentialsSchema = z.object({
  phone: z.string().regex(/^1[3-9]\d{9}$/),
  code: z.string().regex(/^\d{6}$/),
});

/**
 * The real Credentials-provider authorize entry for SMS login. It validates
 * the payload, consumes the one-time code, and creates/merges all database
 * records before Auth.js issues a JWT.
 */
export async function authorizeSmsLogin(
  env: Pick<HonoCtxEnv["Bindings"], "DB" | "KV">,
  credentials: unknown,
): Promise<{
  id: string;
  name: string;
  phone: string;
  authVersion: number;
} | null> {
  const parsed = smsCredentialsSchema.safeParse(credentials);
  if (!parsed.success) return null;
  const { phone, code } = parsed.data;
  if (!(await consumeSmsCode(env.DB, env.KV, phone, code))) return null;

  const tdb = db(env.DB);
  const existingAccount = await tdb.query.accounts.findFirst({
    where: (acc, { eq, and }) =>
      and(eq(acc.provider, "SMS"), eq(acc.providerAccountId, phone)),
  });
  if (existingAccount) return resolveSmsExistingLogin(env, phone);

  const existingUserInfo = await tdb.query.userInfoTable.findFirst({
    where: (userInfo, { eq }) => eq(userInfo.phone, phone),
  });
  if (existingUserInfo) {
    let existingUser = await tdb.query.users.findFirst({
      where: (user, { eq }) => eq(user.id, existingUserInfo.id),
    });
    if (!existingUser) {
      await tdb
        .insert(users)
        .values({
          id: existingUserInfo.id,
          name: existingUserInfo.nickname || genNickname(),
        })
        .onConflictDoNothing();
      existingUser = await tdb.query.users.findFirst({
        where: (user, { eq }) => eq(user.id, existingUserInfo.id),
      });
    }
    if (!existingUser || existingUser.disabled) return null;
    let authVersion = existingUser.auth_version;
    try {
      const mergeResult = await mergeByPhone(
        env.DB,
        env.KV,
        existingUserInfo.id,
        phone,
        {
          manageSmsAccount: true,
          expectedAuthVersion: existingUser.auth_version,
        },
      );
      authVersion = mergeResult.promotedVersion ?? existingUser.auth_version;
    } catch {
      return null;
    }
    return {
      id: existingUserInfo.id,
      name: existingUser.name || existingUserInfo.nickname || genNickname(),
      phone,
      authVersion,
    };
  }

  return registerSmsUser(env, phone);
}

/**
 * Creates user + profile + SMS account + phone-ownership guard in one D1
 * batch. Concurrent first logins serialize; the loser resolves the winner.
 */
async function registerSmsUser(
  env: Pick<HonoCtxEnv["Bindings"], "DB" | "KV">,
  phone: string,
): Promise<{
  id: string;
  name: string;
  phone: string;
  authVersion: number;
} | null> {
  const id = crypto.randomUUID();
  const name = genNickname();
  const uid = nanoid();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO "user"(id,name,role,disabled,auth_version)
       SELECT ?,?, 'customer',0,0
       WHERE NOT EXISTS (SELECT 1 FROM user_info WHERE phone = ?)`,
    ).bind(id, name, phone),
    env.DB.prepare(
      `INSERT INTO user_info(id,uid,nickname,phone,points,create_at)
       SELECT ?,?,?,?,0,?
       WHERE NOT EXISTS (SELECT 1 FROM user_info WHERE phone = ?)`,
    ).bind(id, uid, name, phone, now, phone),
    env.DB.prepare(
      `INSERT INTO account("userId",type,provider,"providerAccountId")
       SELECT ?, 'credentials', 'SMS', ?
       WHERE EXISTS (SELECT 1 FROM user_info WHERE id = ? AND phone = ?)`,
    ).bind(id, phone, id, phone),
  ]);
  const info = await db(env.DB).query.userInfoTable.findFirst({
    where: (ui, { eq }) => eq(ui.phone, phone),
    columns: { id: true, nickname: true },
  });
  if (!info) return null;
  const user = await db(env.DB).query.users.findFirst({
    where: (u, { eq }) => eq(u.id, info.id),
    columns: { id: true, name: true, disabled: true, auth_version: true },
  });
  if (!user || user.disabled) return null;
  return {
    id: user.id,
    name: user.name || info.nickname || genNickname(),
    phone,
    authVersion: user.auth_version,
  };
}

/**
 * Auth.js resolves an existing session cookie before its JWT callback and may
 * link a new OAuth account inside handle-login. Reject an invalid/stale cookie
 * before the OAuth callback runs so old credentials can never create links.
 */
export function hasAuthSessionCookie(cookieHeader: string): boolean {
  return /(?:^|;\s*)(?:__Secure-)?authjs\.session-token(?:\.\d+)?=/.test(
    cookieHeader,
  );
}

function clearAuthSessionCookies(response: Response) {
  const names = ["authjs.session-token", "__Secure-authjs.session-token"];
  for (const name of names) {
    const secure = name.startsWith("__Secure-") ? "; Secure" : "";
    response.headers.append(
      "Set-Cookie",
      `${name}=; Path=/; Max-Age=0; HttpOnly${secure}; SameSite=Lax`,
    );
    for (let i = 0; i < 20; i++) {
      response.headers.append(
        "Set-Cookie",
        `${name}.${i}=; Path=/; Max-Age=0; HttpOnly${secure}; SameSite=Lax`,
      );
    }
  }
}

export async function oauthCallbackSessionGuard(
  c: Context<HonoCtxEnv>,
  next: () => Promise<void>,
) {
  const attemptedCleanupIds = new Set<string>();
  try {
    await processPendingOAuthCleanups(c.env.DB, 5, 25, attemptedCleanupIds);
  } catch (error) {
    console.error("[auth:oauth-cleanup] scheduled recovery failed", error);
  }
  // Cursor inspection has its own error boundary so a failed scheduled pass
  // cannot prevent progress past a poisoned due head.
  try {
    await processOAuthCleanupCursor(c.env.DB, 2, attemptedCleanupIds);
  } catch (error) {
    console.error("[auth:oauth-cleanup] cursor recovery failed", error);
  }
  const path = c.req.path;
  if (
    !path.startsWith("/api/auth/callback/") ||
    path.endsWith("/callback/sms") ||
    path.endsWith("/callback/admin-password")
  )
    return next();
  const cookieHeader = c.req.header("cookie") ?? "";
  if (!hasAuthSessionCookie(cookieHeader)) return next();
  const authUser = await getAuthUser(c);
  if (authUser) return next();
  const response = c.redirect("/login", 302);
  clearAuthSessionCookies(response);
  return response;
}

export const authInit = initAuthConfig(async (c: Context<HonoCtxEnv>) => {
  const aliyunClient = c.get("AliyunClient");

  const baseAdapter = DrizzleAdapter(db(c.env.DB));
  const tdb = db(c.env.DB);
  const oauthFlow: {
    createdUserId: string | null;
    linked: {
      provider: string;
      providerAccountId: string;
      userId: string;
      writeToken: string;
    } | null;
    newClaim: { writeToken: string; unionid: string; userId: string } | null;
    identityCommitted: boolean;
  } = {
    createdUserId: null,
    linked: null,
    newClaim: null,
    identityCommitted: false,
  };

  const cleanupOAuthAttempt = async (
    account:
      | {
          provider?: string;
          providerAccountId?: string;
          userId?: string;
          type?: string;
        }
      | null
      | undefined,
  ) => {
    if (
      account?.type === "credentials" ||
      oauthFlow.identityCommitted ||
      (!oauthFlow.createdUserId && !oauthFlow.linked && !oauthFlow.newClaim)
    )
      return;
    try {
      const statements: D1PreparedStatement[] = [];
      if (oauthFlow.linked) {
        const linked = oauthFlow.linked;
        statements.push(
          c.env.DB.prepare(
            `DELETE FROM account
           WHERE write_token = ? AND userId = ? AND provider = ? AND providerAccountId = ?`,
          ).bind(
            linked.writeToken,
            linked.userId,
            linked.provider,
            linked.providerAccountId,
          ),
        );
      }
      if (oauthFlow.newClaim) {
        statements.push(
          c.env.DB.prepare(
            `DELETE FROM wechat_unionid_claims
           WHERE write_token = ? AND unionid = ? AND user_id = ?`,
          ).bind(
            oauthFlow.newClaim.writeToken,
            oauthFlow.newClaim.unionid,
            oauthFlow.newClaim.userId,
          ),
        );
      }
      if (oauthFlow.createdUserId) {
        const id = oauthFlow.createdUserId;
        statements.push(
          c.env.DB.prepare(
            `DELETE FROM "user"
           WHERE id = ?
             AND NOT EXISTS (SELECT 1 FROM account WHERE userId = ?)
             AND NOT EXISTS (SELECT 1 FROM user_info WHERE id = ?)
             AND NOT EXISTS (SELECT 1 FROM wechat_unionid_claims WHERE user_id = ?)`,
          ).bind(id, id, id, id),
        );
      }
      if (statements.length === 0) return;
      let lastError: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await c.env.DB.batch(statements);
          oauthFlow.linked = null;
          oauthFlow.newClaim = null;
          oauthFlow.createdUserId = null;
          return;
        } catch (error) {
          lastError = error;
          console.error(
            `[auth:oauth-cleanup] atomic cleanup failed (attempt ${attempt}/3)`,
            error,
          );
        }
      }
      throw lastError;
    } catch (error) {
      // Statement construction errors and exhausted retries are logged and
      // persisted for idempotent recovery on a later auth request.
      console.error("[auth:oauth-cleanup] cleanup exhausted or invalid", error);
      await enqueueOAuthCleanup(c.env.DB, oauthFlow, error);
    }
  };
  type AdapterAccountUser = Awaited<
    ReturnType<NonNullable<typeof baseAdapter.getUserByAccount>>
  >;
  const adapter = {
    ...baseAdapter,
    async createUser(
      user: Parameters<NonNullable<typeof baseAdapter.createUser>>[0],
    ) {
      const created = await baseAdapter.createUser!(user);
      oauthFlow.createdUserId = created.id;
      try {
        const row = await tdb.query.users.findFirst({
          where: (u, { eq }) => eq(u.id, created.id),
          columns: { role: true, auth_version: true },
        });
        return {
          ...created,
          authVersion: row?.auth_version ?? 0,
          role: row?.role ?? "customer",
        } as unknown as Awaited<
          ReturnType<NonNullable<typeof baseAdapter.createUser>>
        >;
      } catch (error) {
        await cleanupOAuthAttempt({
          provider: "pending",
          providerAccountId: "pending",
          userId: created.id,
          type: "oauth",
        });
        throw error;
      }
    },
    async getUser(id: Parameters<NonNullable<typeof baseAdapter.getUser>>[0]) {
      const base = await baseAdapter.getUser!(id);
      if (!base) return null;
      const row = await tdb.query.users.findFirst({
        where: (u, { eq }) => eq(u.id, base.id),
        columns: { role: true, disabled: true, auth_version: true },
      });
      if (!row || row.disabled) return null;
      const cookieHeader = c.req.header("cookie") ?? "";
      if (hasAuthSessionCookie(cookieHeader)) {
        const authUser = await getAuthUser(c);
        const authId =
          authUser?.user?.id ??
          (authUser?.token?.sub as string | undefined) ??
          null;
        const tokenVersion = (
          authUser as { token?: { authVersion?: unknown } } | null
        )?.token?.authVersion;
        if (
          !authUser ||
          authId !== base.id ||
          typeof tokenVersion !== "number" ||
          tokenVersion !== row.auth_version
        )
          return null;
        return {
          ...base,
          authVersion: tokenVersion,
          role: row.role,
        } as unknown as Awaited<
          ReturnType<NonNullable<typeof baseAdapter.getUser>>
        >;
      }
      return {
        ...base,
        authVersion: row.auth_version,
        role: row.role,
      } as unknown as Awaited<
        ReturnType<NonNullable<typeof baseAdapter.getUser>>
      >;
    },
    async getUserByAccount(
      providerAccount: ProviderAccountLookup,
    ): Promise<AdapterAccountUser> {
      console.log("[auth:adapter] getUserByAccount", {
        provider: providerAccount.provider,
        accountId: providerAccount.providerAccountId.slice(-8),
      });
      const result = await baseAdapter.getUserByAccount!(providerAccount);
      if (result) {
        const row = await tdb.query.users.findFirst({
          where: (u, { eq }) => eq(u.id, result.id),
          columns: { role: true, disabled: true, auth_version: true },
        });
        if (!row || row.disabled) return null;
        return {
          ...result,
          authVersion: row.auth_version,
          role: row.role,
        } as unknown as AdapterAccountUser;
      }

      // Query paths are read-only. Cross-provider dedup is handled by the
      // UnionID merge transaction, never by writing an account during lookup.
      return null;
    },
    async linkAccount(
      account: Parameters<NonNullable<typeof baseAdapter.linkAccount>>[0],
    ) {
      try {
        // Auth.js links OAuth accounts before the JWT callback. Re-check the
        // target account/version here so a guard-pass then promotion cannot
        // attach a new credential to the old identity.
        const target = await tdb.query.users.findFirst({
          where: (u, { eq }) => eq(u.id, account.userId),
          columns: { disabled: true, auth_version: true },
        });
        if (!target || target.disabled)
          throw new Error("OAuth link target is unavailable");
        const cookieHeader = c.req.header("cookie") ?? "";
        let expectedVersion = target.auth_version;
        if (hasAuthSessionCookie(cookieHeader)) {
          const authUser = await getAuthUser(c);
          const authId =
            authUser?.user?.id ??
            (authUser?.token?.sub as string | undefined) ??
            null;
          const tokenVersion = (
            authUser as { token?: { authVersion?: unknown } } | null
          )?.token?.authVersion;
          if (
            !authUser ||
            authId !== account.userId ||
            typeof tokenVersion !== "number" ||
            tokenVersion !== target.auth_version
          ) {
            throw new Error("OAuth link session is no longer valid");
          }
          expectedVersion = tokenVersion;
        }

        // Conditional write: re-check target version/enabled and provider
        // ownership in the same batch as the account INSERT. A concurrent
        // promotion/disable or a conflicting provider owner rolls back the link.
        let linkBatchResults: readonly unknown[] = [];
        try {
          linkBatchResults = await tdb.batch([
            tdb.insert(oauthLinkAssertions).values({
              ok: sql`CASE WHEN EXISTS (
            SELECT 1 FROM "user" WHERE id = ${account.userId}
              AND disabled = 0 AND auth_version = ${expectedVersion}
          ) THEN 1 ELSE 0 END`,
            }),
            tdb
              .insert(accounts)
              .values({
                userId: account.userId,
                type: account.type,
                provider: account.provider,
                providerAccountId: account.providerAccountId,
                refresh_token: (account.refresh_token as string | null) ?? null,
                access_token: (account.access_token as string | null) ?? null,
                expires_at:
                  typeof account.expires_at === "number"
                    ? account.expires_at
                    : null,
                token_type: (account.token_type as string | null) ?? null,
                scope: (account.scope as string | null) ?? null,
                id_token: (account.id_token as string | null) ?? null,
                session_state: (account.session_state as string | null) ?? null,
                write_token: crypto.randomUUID(),
              })
              .onConflictDoNothing()
              .returning({
                userId: accounts.userId,
                writeToken: accounts.write_token,
              }),
            tdb.insert(oauthLinkAssertions).values({
              ok: sql`CASE WHEN (
            SELECT userId FROM account
            WHERE provider = ${account.provider}
              AND providerAccountId = ${account.providerAccountId}
          ) = ${account.userId} THEN 1 ELSE 0 END`,
            }),
            tdb.delete(oauthLinkAssertions),
          ] as unknown as Parameters<typeof tdb.batch>[0]);
        } catch (error) {
          // The outer linkAccount catch performs one unified compensation.
          throw error;
        }
        const rawInsert = linkBatchResults[1] as unknown;
        const insertedRows = Array.isArray(rawInsert)
          ? rawInsert
          : ((rawInsert as { results?: unknown[] } | null)?.results ?? []);
        const inserted = insertedRows[0] as
          | { userId?: unknown; writeToken?: unknown }
          | undefined;
        oauthFlow.linked = inserted?.writeToken
          ? {
              provider: account.provider,
              providerAccountId: account.providerAccountId,
              userId: account.userId,
              writeToken: String(inserted.writeToken),
            }
          : null;
      } catch (error) {
        await cleanupOAuthAttempt({
          provider: account.provider,
          providerAccountId: account.providerAccountId,
          userId: account.userId,
          type: account.type,
        });
        throw error;
      }
    },
  };

  const config: AuthConfig = {
    adapter,
    secret:
      c.env.AUTH_SECRET ||
      (import.meta.env.DEV
        ? "diceshock-dev-secret-do-not-use-in-production"
        : ""),
    providers: [],
    session: { strategy: "jwt" },
    trustHost: true,
    basePath: "/api/auth",
    // Auth.js 出错时跳转到首页（带 error 参数），而不是内置的丑陋错误页
    pages: {
      error: "/",
    },
    logger: {
      error(code: unknown, ...message: unknown[]) {
        console.error("[Auth.js:error]", code);
        for (const m of message) {
          if (m && typeof m === "object") {
            const err = m as {
              cause?: unknown;
              message?: string;
              name?: string;
              stack?: string;
            };
            if (err.message)
              console.error("[Auth.js:error] message:", err.message);
            if (err.name) console.error("[Auth.js:error] name:", err.name);
            if (err.cause)
              console.error(
                "[Auth.js:error] cause:",
                JSON.stringify(err.cause, null, 2),
              );
            if (err.stack) console.error("[Auth.js:error] stack:", err.stack);
          } else if (m != null) {
            console.error("[Auth.js:error] detail:", m);
          }
        }
      },
      warn(code: unknown) {
        console.warn("[Auth.js:warn]", code);
      },
      debug(code: unknown, ...message: unknown[]) {
        console.log("[Auth.js:debug]", code, ...message);
      },
    },
    callbacks: {
      async signIn({ user, account, profile }) {
        console.log("[auth:signIn] callback", {
          userId: user?.id?.slice(-8),
          provider: account?.provider,
          profileId: profile?.id ? String(profile.id).slice(-8) : undefined,
        });
        return true; // 允许登录
      },
      async jwt({ token, user, account, profile }) {
        try {
          const result = await (async () => {
            if (user) {
              token.sub = user.id;
              token.name = user.name;
              if ("phone" in user && user.phone) token.phone = user.phone;
            }
            let promotedVersion: number | undefined;
            const oauthBinding =
              account &&
              token.sub &&
              account.type !== "credentials" &&
              account.providerAccountId
                ? {
                    provider: account.provider,
                    providerAccountId: account.providerAccountId,
                    userId: token.sub as string,
                  }
                : undefined;

            // Revoke stale JWTs whenever the account auth_version was bumped (for
            // example after an admin role grant or credential reset).
            if (token.sub) {
              const dbUser = await db(c.env.DB).query.users.findFirst({
                where: (u, { eq }) => eq(u.id, token.sub as string),
                columns: { role: true, disabled: true, auth_version: true },
              });
              if (dbUser) {
                const tokenVersion =
                  typeof token.authVersion === "number" ? token.authVersion : 0;
                const rawUser = user as
                  | { authVersion?: unknown; auth_version?: unknown }
                  | null
                  | undefined;
                const signInVersion =
                  typeof rawUser?.authVersion === "number"
                    ? rawUser.authVersion
                    : typeof rawUser?.auth_version === "number"
                      ? rawUser.auth_version
                      : null;
                if (
                  dbUser.disabled ||
                  (!account && tokenVersion !== dbUser.auth_version) ||
                  (account &&
                    signInVersion !== null &&
                    signInVersion !== dbUser.auth_version) ||
                  (account &&
                    account.type !== "credentials" &&
                    signInVersion === null)
                )
                  return null;
                token.authVersion = dbUser.auth_version;
                token.role = dbUser.role;
              }
            }

            if (account && profile && token.sub) {
              try {
                console.log("[auth:jwt] START merge block", {
                  provider: account.provider,
                  sub: (token.sub as string).slice(-8),
                });
                const unionid = getWechatProfileString(profile, "unionid");
                if (unionid) {
                  console.log("[auth:jwt] calling mergeByUnionid", {
                    unionid: unionid.slice(0, 8),
                  });
                  const unionidResult = await mergeByUnionid(
                    c.env.DB,
                    c.env.KV,
                    token.sub as string,
                    unionid,
                    {
                      expectedAuthVersion:
                        typeof token.authVersion === "number"
                          ? token.authVersion
                          : undefined,
                      oauthBinding,
                      onClaimInserted: (claim) => {
                        oauthFlow.newClaim = claim;
                      },
                    },
                  );
                  console.log("[auth:jwt] mergeByUnionid RETURNED", {
                    merged: unionidResult.merged,
                  });
                  if (
                    unionidResult.merged ||
                    unionidResult.promotedVersion !== undefined
                  )
                    oauthFlow.identityCommitted = true;
                  if (unionidResult.newClaim)
                    oauthFlow.newClaim = unionidResult.newClaim;
                  if (unionidResult.promotedVersion !== undefined)
                    promotedVersion = unionidResult.promotedVersion;
                  if (unionidResult.merged) {
                    console.log("[auth:unionid-merge]", {
                      userId: (token.sub as string).slice(-8),
                      unionid: unionid.slice(0, 8),
                      mergedUserIds: unionidResult.mergedUserIds,
                    });
                  }
                }

                console.log("[auth:jwt] checking phone merge");
                const tdbPhone = db(c.env.DB);
                const userInfoForMerge =
                  await tdbPhone.query.userInfoTable.findFirst({
                    where: (ui, { eq }) => eq(ui.id, token.sub as string),
                    columns: { phone: true },
                  });
                if (userInfoForMerge?.phone) {
                  console.log("[auth:jwt] calling mergeByPhone", {
                    phone: userInfoForMerge.phone,
                  });
                  const phoneResult = await mergeByPhone(
                    c.env.DB,
                    c.env.KV,
                    token.sub as string,
                    userInfoForMerge.phone,
                    {
                      expectedAuthVersion:
                        typeof token.authVersion === "number"
                          ? token.authVersion
                          : undefined,
                      oauthBinding,
                    },
                  );
                  console.log("[auth:jwt] mergeByPhone RETURNED", {
                    merged: phoneResult.merged,
                  });
                  if (
                    phoneResult.merged ||
                    phoneResult.promotedVersion !== undefined
                  )
                    oauthFlow.identityCommitted = true;
                  if (phoneResult.promotedVersion !== undefined)
                    promotedVersion = phoneResult.promotedVersion;
                  if (phoneResult.merged) {
                    console.log("[auth:wechat-phone-merge]", {
                      userId: (token.sub as string).slice(-8),
                      phone: userInfoForMerge.phone,
                      mergedUserIds: phoneResult.mergedUserIds,
                    });
                  }
                }
                console.log("[auth:jwt] END merge block OK");
              } catch (mergeErr) {
                // Identity, privilege and transaction-assertion failures are
                // terminal for this login. The outer JWT wrapper performs exact
                // compensation for any unfinished OAuth user/association.
                console.error("[auth:merge-failed] Refusing login:", mergeErr);
                throw mergeErr;
              }
            }

            // Phone-based merge for SMS login (Auth.js provider id is "sms")
            if (
              account?.provider === SMS_AUTH_PROVIDER_ID &&
              token.sub &&
              token.phone
            ) {
              try {
                const phone = token.phone as string;
                const mergeResult = await mergeByPhone(
                  c.env.DB,
                  c.env.KV,
                  token.sub as string,
                  phone,
                  {
                    manageSmsAccount: true,
                    requireExistingSmsAccount: true,
                    expectedAuthVersion:
                      typeof token.authVersion === "number"
                        ? token.authVersion
                        : undefined,
                  },
                );
                if (mergeResult.promotedVersion !== undefined)
                  promotedVersion = mergeResult.promotedVersion;
                if (mergeResult.merged) {
                  console.log("[auth:phone-merge] SMS login triggered merge", {
                    userId: (token.sub as string).slice(-8),
                    phone,
                    mergedUserIds: mergeResult.mergedUserIds,
                    finalRole: mergeResult.role,
                  });
                }
                token.role = mergeResult.role as UserRole;
              } catch (mergeErr) {
                console.error(
                  "[auth:sms-merge-failed] Refusing SMS login after merge failure:",
                  mergeErr,
                );
                throw mergeErr;
              }
            }

            if (token.sub) {
              const tokenSub = token.sub;
              const tdb = db(c.env.DB);
              const dbUser = await tdb.query.users.findFirst({
                where: (u, { eq }) => eq(u.id, tokenSub),
                columns: { role: true, disabled: true, auth_version: true },
              });
              if (!dbUser || dbUser.disabled) return null;
              const startVersion =
                typeof token.authVersion === "number"
                  ? token.authVersion
                  : null;
              const allowedVersion = promotedVersion ?? startVersion;
              if (
                allowedVersion !== null &&
                dbUser.auth_version !== allowedVersion
              )
                return null;
              token.role = dbUser.role as UserRole;
              // Only the exact version produced by this transaction (or the
              // trusted starting version) may be signed into the new JWT.
              token.authVersion = allowedVersion ?? dbUser.auth_version;
            }
            if (
              account &&
              token.sub &&
              account.type !== "credentials" &&
              account.providerAccountId
            ) {
              const bound = await c.env.DB.prepare(
                `SELECT 1 AS ok FROM account
             WHERE provider = ? AND providerAccountId = ? AND userId = ?`,
              )
                .bind(account.provider, account.providerAccountId, token.sub)
                .first<{ ok: number }>();
              if (!bound) return null;
            }

            if (
              account?.provider === "wechat-mp" &&
              profile &&
              getWechatProfileString(profile, "nickname")
            ) {
              token.name = getWechatProfileString(profile, "nickname");
            }

            return token;
          })();
          if (result === null) await cleanupOAuthAttempt(account);
          return result;
        } catch (error) {
          await cleanupOAuthAttempt(account);
          throw error;
        }
      },
      async session({ session, token }) {
        if (!session.user || !token.sub) return session;

        session.user.id = token.sub;
        session.user.name = token.name as string;
        session.user.role = (token.role as UserRole) ?? "customer";

        return session;
      },
    },
    events: {
      signIn({ user, account, isNewUser }) {
        console.log("[Auth.js:event] signIn", {
          userId: user?.id?.slice(-8),
          provider: account?.provider,
          isNewUser,
        });
      },
      createUser({ user }) {
        console.log("[Auth.js:event] createUser", {
          userId: user?.id?.slice(-8),
          name: user?.name,
        });
      },
      linkAccount({ user, account }) {
        console.log("[Auth.js:event] linkAccount", {
          userId: user?.id?.slice(-8),
          provider: account?.provider,
          providerAccountId: account?.providerAccountId?.slice(-8),
        });
      },
      signOut(message) {
        const token = "token" in message ? message.token : null;
        console.log("[Auth.js:event] signOut", {
          sub: (token as { sub?: string } | null)?.sub?.slice(-8),
        });
      },
    },
  };

  if (c.env.WECHAT_OPEN_APP_ID && c.env.WECHAT_OPEN_APP_SECRET) {
    config.providers.push(
      WechatOpen({
        clientId: c.env.WECHAT_OPEN_APP_ID,
        clientSecret: c.env.WECHAT_OPEN_APP_SECRET,
      }),
    );
  }

  if (c.env.WECHAT_MP_APP_ID && c.env.WECHAT_MP_APP_SECRET) {
    config.providers.push(
      WechatMP({
        clientId: c.env.WECHAT_MP_APP_ID,
        clientSecret: c.env.WECHAT_MP_APP_SECRET,
      }),
    );
    config.providers.push(
      WechatMPSilent({
        clientId: c.env.WECHAT_MP_APP_ID,
        clientSecret: c.env.WECHAT_MP_APP_SECRET,
      }),
    );
  }

  // ─── Admin Password Login ─────────────────────────────────────
  config.providers.push(
    Credentials({
      id: "admin-password",
      name: "Admin Password",
      credentials: {
        account: { label: "Account", type: "text" },
        password: { label: "Password", type: "password" },
        botcheck: { label: "Botcheck", type: "text" },
      },
      authorize: async (credentials) => {
        const { account, password, botcheck } = credentials as {
          account: string;
          password: string;
          botcheck?: string;
        };

        if (!account || !password) return null;

        // CAPTCHA is mandatory in deployed environments whenever it is
        // configured; a request that omits botcheck cannot bypass it.
        const captchaSceneId = (c.env as unknown as Record<string, unknown>)
          .CAPTCHA_SCENE_ID as string | undefined;
        const captchaRequired =
          !import.meta.env.DEV && (await captchaEnabled(c.env));
        if (captchaRequired && !botcheck) return null;
        if (botcheck && captchaSceneId) {
          const verified = await verifyCaptchaToken(
            c.env as unknown as Record<string, unknown>,
            botcheck,
            captchaSceneId,
            { failClosed: captchaRequired },
          );
          if (!verified) return null;
        }

        const tdb = db(c.env.DB);

        // Look up user by phone or uid
        const userInfo = await tdb.query.userInfoTable.findFirst({
          where: (ui, { eq, or }) =>
            or(eq(ui.phone, account), eq(ui.uid, account)),
          columns: { id: true },
        });
        if (!userInfo) return null;

        const user = await tdb.query.users.findFirst({
          where: (u, { eq }) => eq(u.id, userInfo.id),
          columns: {
            id: true,
            name: true,
            role: true,
            disabled: true,
            auth_version: true,
          },
        });
        if (!user || user.disabled) return null;
        if (!DASH_ROLES.has(user.role)) return null;
        const authVersion = user.auth_version;

        // Verify password
        const cred = await tdb
          .select()
          .from(userCredentialsTable)
          .where(drizzle.eq(userCredentialsTable.user_id, user.id))
          .get();
        if (!cred) return null;

        const valid = await verifyPassword(
          password,
          cred.password_hash,
          cred.salt,
          cred.iterations,
        );
        if (!valid) return null;

        const current = await tdb.query.users.findFirst({
          where: (u, { eq }) => eq(u.id, user.id),
          columns: { role: true, disabled: true, auth_version: true },
        });
        if (
          !current ||
          current.disabled ||
          current.auth_version !== authVersion ||
          !DASH_ROLES.has(current.role)
        )
          return null;

        return {
          id: user.id,
          name: user.name ?? "admin",
          authVersion: current.auth_version,
        };
      },
    }),
  );

  if (!aliyunClient) return config;

  config.providers.push(
    Credentials({
      id: SMS_AUTH_PROVIDER_ID,
      name: "SMS",
      credentials: {
        phone: { label: "Phone", type: "text" },
        code: { label: "Code", type: "text" },
      },
      authorize: async (credentials) => authorizeSmsLogin(c.env, credentials),
    }),
  );

  return config;
});

function getWechatProfileString(
  profile: object,
  key: keyof WechatUserInfoResponse,
) {
  const value = (profile as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

export const userInjMiddleware = FACTORY.createMiddleware(async (c, next) => {
  // 排除认证路由，这些路由由 authHandler 处理
  if (c.req.path.startsWith("/api/auth/")) return next();

  if (import.meta.env.DEV) {
    const testRole = c.req.header("X-Test-Role");
    if (testRole === "staff" || testRole === "admin") {
      const TEST_USER_ID = "e2e-test-staff-001";
      const tdb = db(c.env.DB);
      const userInfo = await tdb.query.userInfoTable.findFirst({
        where: (u, { eq }) => eq(u.id, TEST_USER_ID),
      });

      if (userInfo) {
        injectCrossDataToCtx(c, {
          UserInfo: {
            phone: userInfo.phone,
            uid: userInfo.uid,
            nickname: userInfo.nickname,
            meta: userInfo.meta ?? null,
            preferred_store_id: userInfo.preferred_store_id ?? null,
            preferred_locale: userInfo.preferred_locale ?? null,
            preferred_theme: userInfo.preferred_theme ?? null,
            avatar_url: userInfo.avatar_url ?? null,
          },
        });
      }

      return next();
    }

    // Customer test role: inject cross-data for the specified user
    if (testRole === "customer") {
      const testUserId = c.req.header("X-Test-UserId");
      if (testUserId) {
        const tdb = db(c.env.DB);
        const userInfo = await tdb.query.userInfoTable.findFirst({
          where: (u, { eq }) => eq(u.id, testUserId),
        });
        if (userInfo) {
          injectCrossDataToCtx(c, {
            UserInfo: {
              phone: userInfo.phone,
              uid: userInfo.uid,
              nickname: userInfo.nickname,
              meta: userInfo.meta ?? null,
              preferred_store_id: userInfo.preferred_store_id ?? null,
              preferred_locale: userInfo.preferred_locale ?? null,
              preferred_theme: userInfo.preferred_theme ?? null,
              avatar_url: userInfo.avatar_url ?? null,
            },
          });
        }
        return next();
      }
    }
  }

  const authUser = await getAuthUser(c);

  // 在 JWT 策略下，用户 ID 存储在 token.sub 中
  const id = authUser?.token?.sub || authUser?.user?.id;

  if (!authUser || !id) return next();

  // 确保用户存在于 user 表中（JWT 策略可能不会自动保存）
  const userExists = await db(c.env.DB).query.users.findFirst({
    where: (user, { eq }) => eq(user.id, id),
  });

  // A merged/disabled account must not get its profile recreated. Its old
  // JWT will still be rejected by the API guards.
  if (userExists?.disabled) return next();

  // Never materialize an unknown user/profile from a historical JWT. OAuth
  // accounts are created by the adapter; SMS accounts by authorizeSmsLogin.
  if (!userExists) return next();

  const userInfoRaw = await db(c.env.DB).query.userInfoTable.findFirst({
    where: (userInfo, { eq }) => eq(userInfo.id, id),
  });

  if (!userInfoRaw) {
    const nickname =
      authUser.user?.name || authUser.token?.name || genNickname();
    const isAutoNickname = /^The Shock [0-9a-f]{5}$/.test(nickname);

    const uid = nanoid();

    // Set preferred store/locale from the current page context.
    // These are set by the storeLocale middleware on store-prefixed paths
    // (e.g. /jdk-ja/...). During OAuth callbacks (/api/auth/*) the middleware
    // skips, so these will be undefined — preferences stay null until the
    // user visits a store page.
    const storeCode = c.get("StoreCode");
    const localeCode = c.get("LocaleCode");
    let preferredStoreId: string | null = null;

    if (storeCode) {
      const tdb = db(c.env.DB);
      const store = await tdb.query.storesTable.findFirst({
        where: (s, { eq }) => eq(s.code, storeCode),
      });
      preferredStoreId = store?.id ?? null;
    }

    const [userInfo] = await db(c.env.DB)
      .insert(userInfoTable)
      .values({
        id,
        uid,
        nickname,
        // Phone binding is only established by verified flows, never from a
        // historical JWT claim.
        phone: null,
        meta: isAutoNickname ? { auto_nickname: true } : null,
        preferred_store_id: preferredStoreId,
        preferred_locale: localeCode ?? null,
      })
      .returning();

    if (userInfo)
      injectCrossDataToCtx(c, {
        UserInfo: {
          phone: null,
          uid: userInfo.uid,
          nickname: userInfo.nickname,
          meta: userInfo.meta ?? null,
          preferred_store_id: userInfo.preferred_store_id ?? null,
          preferred_locale: userInfo.preferred_locale ?? null,
          preferred_theme: userInfo.preferred_theme ?? null,
          avatar_url: null,
        },
      });

    return next();
  }

  // The JWT phone claim is historical. Never let an old session overwrite the
  // authoritative phone in user_info after an account has been rebound.

  // 如果用户昵称是自动生成的，且 OAuth 登录带来了真实昵称，则更新
  const oauthName = authUser.user?.name || authUser.token?.name;
  if (
    userInfoRaw.meta?.auto_nickname &&
    oauthName &&
    oauthName !== userInfoRaw.nickname &&
    !/^The Shock [0-9a-f]{5}$/.test(oauthName)
  ) {
    const tdb = db(c.env.DB);
    await tdb
      .update(userInfoTable)
      .set({ nickname: oauthName, meta: null })
      .where(drizzle.eq(userInfoTable.id, id));
    userInfoRaw.nickname = oauthName;
    userInfoRaw.meta = null;
  }

  injectCrossDataToCtx(c, {
    UserInfo: {
      phone: userInfoRaw.phone,
      uid: userInfoRaw.uid,
      nickname: userInfoRaw.nickname,
      meta: userInfoRaw.meta ?? null,
      preferred_store_id: userInfoRaw.preferred_store_id ?? null,
      preferred_locale: userInfoRaw.preferred_locale ?? null,
      preferred_theme: userInfoRaw.preferred_theme ?? null,
      avatar_url: userInfoRaw.avatar_url ?? null,
    },
  });

  return next();
});

const WHITE_LIST = [/^\/me/] satisfies RegExp[];

export const authGuard = FACTORY.createMiddleware(async (c, next) => {
  if (!WHITE_LIST.some((i) => i.test(c.req.path))) return next();

  const { UserInfo } = c.get("InjectCrossData") ?? {};

  if (UserInfo) return next();

  c.redirect("/");
});

export const dashGuard = FACTORY.createMiddleware(async (c, next) => {
  const authUser = await getAuthUser(c).catch((err) => {
    console.warn("[dashGuard] getAuthUser failed:", err?.message ?? err);
    return null;
  });
  const role = (authUser?.token?.role as UserRole) ?? "customer";
  const accountId = authUser?.token?.sub;
  const account = accountId
    ? await db(c.env.DB).query.users.findFirst({
        where: (u, { eq }) => eq(u.id, accountId),
        columns: { role: true, disabled: true },
      })
    : null;

  if (
    !account ||
    account.disabled ||
    (account.role !== "admin" && account.role !== "staff")
  ) {
    console.warn("[dashGuard] rejected:", {
      path: c.req.path,
      role,
      hasToken: !!authUser?.token,
      sub: authUser?.token?.sub ?? null,
    });
    return c.redirect("/login");
  }

  return next();
});
