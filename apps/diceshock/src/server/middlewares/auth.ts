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
import { createSelectSchema } from "drizzle-zod";
import type { Context } from "hono";
import { nanoid } from "nanoid/non-secure";
import type z from "zod/v4";
import { DASH_ROLES } from "@/shared/constants";
import type { HonoCtxEnv } from "@/shared/types";
import type { WechatUserInfoResponse } from "@/types/wechat";
import { FACTORY } from "../factory";
import { WechatMP, WechatMPSilent, WechatOpen } from "../providers/wechat";
import { injectCrossDataToCtx } from "../utils";
import { genNickname, getSmsTmpCodeKey } from "../utils/auth";
import { captchaEnabled, verifyCaptchaToken } from "../utils/captcha";
import { verifyPassword } from "../utils/password";
import { mergeByPhone, mergeByUnionid } from "../utils/phoneMerge";

declare module "@auth/core/types" {
  interface User {
    role?: string;
  }
}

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
): Promise<{ id: string; name: string; phone: string } | null> {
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

  try {
    await mergeByPhone(env.DB, env.KV, existingUser.id, phone);
  } catch (error) {
    console.error("[sms-login] merge rejected", error);
    return null;
  }
  return {
    id: existingUser.id,
    name: existingUser.name || genNickname(),
    phone,
  };
}
type ProviderAccountLookup = { provider: string; providerAccountId: string };

export const authInit = initAuthConfig(async (c: Context<HonoCtxEnv>) => {
  const aliyunClient = c.get("AliyunClient");

  const WECHAT_PROVIDERS = ["wechat-open", "wechat-mp", "wechat-mp-silent"];
  const baseAdapter = DrizzleAdapter(db(c.env.DB));
  const tdb = db(c.env.DB);
  type AdapterAccountUser = Awaited<
    ReturnType<NonNullable<typeof baseAdapter.getUserByAccount>>
  >;
  const adapter = {
    ...baseAdapter,
    async getUserByAccount(
      providerAccount: ProviderAccountLookup,
    ): Promise<AdapterAccountUser> {
      console.log("[auth:adapter] getUserByAccount", {
        provider: providerAccount.provider,
        accountId: providerAccount.providerAccountId.slice(-8),
      });
      const result = await baseAdapter.getUserByAccount!(providerAccount);
      if (result) {
        console.log("[auth:adapter] found user directly", {
          userId: result.id.slice(-8),
        });
        return result;
      }

      if (!WECHAT_PROVIDERS.includes(providerAccount.provider)) return null;

      for (const altProvider of WECHAT_PROVIDERS) {
        if (altProvider === providerAccount.provider) continue;
        const altResult = await baseAdapter.getUserByAccount!({
          ...providerAccount,
          provider: altProvider,
        });
        if (altResult) {
          console.log("[auth:adapter] found user via alt provider", {
            altProvider,
            userId: altResult.id.slice(-8),
          });
          await tdb
            .insert(accounts)
            .values({
              userId: altResult.id,
              type: "oauth",
              provider: providerAccount.provider,
              providerAccountId: providerAccount.providerAccountId,
            })
            .onConflictDoNothing();
          return altResult;
        }
      }
      console.log("[auth:adapter] no existing user found, will create new");
      return null;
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
        if (user) {
          token.sub = user.id;
          token.name = user.name;
          if ("phone" in user && user.phone) token.phone = user.phone;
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
              );
              console.log("[auth:jwt] mergeByUnionid RETURNED", {
                merged: unionidResult.merged,
              });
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
              );
              console.log("[auth:jwt] mergeByPhone RETURNED", {
                merged: phoneResult.merged,
              });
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
            console.error(
              "[auth:merge-failed] Non-fatal merge error:",
              mergeErr,
            );
          }
        }

        // Phone-based merge for SMS login
        if (account?.provider === "SMS" && token.sub && token.phone) {
          try {
            const phone = token.phone as string;
            const mergeResult = await mergeByPhone(
              c.env.DB,
              c.env.KV,
              token.sub as string,
              phone,
            );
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
            columns: { role: true },
          });
          token.role = (dbUser?.role ?? "customer") as UserRole;
        }

        if (
          account?.provider === "wechat-mp" &&
          profile &&
          getWechatProfileString(profile, "nickname")
        ) {
          token.name = getWechatProfileString(profile, "nickname");
        }

        return token;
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
          columns: { id: true, name: true, role: true, disabled: true },
        });
        if (!user || user.disabled) return null;
        if (!DASH_ROLES.has(user.role)) return null;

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

        return { id: user.id, name: user.name ?? "admin" };
      },
    }),
  );

  if (!aliyunClient) return config;

  const { KV } = c.env;

  config.providers.push(
    Credentials({
      name: "SMS",
      credentials: {
        phone: { label: "Phone", type: "text" },
        code: { label: "Code", type: "text" },
      },
      authorize: async (credentials) => {
        const { phone, code } = credentials as { phone: string; code: string };

        console.log("[登录流程] 开始验证登录", {
          phone,
          codeLength: code?.length,
        });

        const smsCode = await KV.get(getSmsTmpCodeKey(phone));

        console.log("[登录流程] 验证码验证", {
          phone,
          codeMatch: smsCode === code,
          storedCode: smsCode ? "***" : null,
        });

        if (smsCode !== code) {
          console.log("[登录流程] 验证码错误，登录失败", { phone });
          return null;
        }

        const tdb = db(c.env.DB);

        // 查找该手机号是否已经存在账号
        console.log("[登录流程] 查找现有账号", { phone });
        const existingAccount = await tdb.query.accounts.findFirst({
          where: (acc, { eq, and }) =>
            and(eq(acc.provider, "SMS"), eq(acc.providerAccountId, phone)),
        });

        // 如果账号已存在，必须核对当前用户状态与绑定手机号
        if (existingAccount) {
          console.log("[登录流程] 找到现有账号", {
            userId: existingAccount.userId,
          });
          const resolved = await resolveSmsExistingLogin(c.env, phone);
          if (!resolved) {
            console.log("[登录流程] 现有 SMS 身份与当前绑定不一致，拒绝登录", {
              userId: existingAccount.userId,
            });
            return null;
          }
          return resolved;
        }

        // 如果账号不存在，检查 userInfoTable 中是否有相同手机号的用户
        console.log("[登录流程] 未找到现有账号，检查 userInfoTable", { phone });
        const existingUserInfo = await tdb.query.userInfoTable.findFirst({
          where: (userInfo, { eq }) => eq(userInfo.phone, phone),
        });

        if (existingUserInfo) {
          console.log("[登录流程] 在 userInfoTable 中找到现有用户", {
            userId: existingUserInfo.id,
            uid: existingUserInfo.uid,
          });

          // 确保 users 表中存在该用户
          let existingUser = await tdb.query.users.findFirst({
            where: (user, { eq }) => eq(user.id, existingUserInfo.id),
          });

          if (!existingUser) {
            console.log("[登录流程] users 表中不存在，创建用户记录", {
              userId: existingUserInfo.id,
            });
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

          // 确保 account 表中存在记录
          const accountExists = await tdb.query.accounts.findFirst({
            where: (acc, { eq, and }) =>
              and(eq(acc.provider, "SMS"), eq(acc.providerAccountId, phone)),
          });

          if (!accountExists) {
            console.log("[登录流程] account 表中不存在，创建 account 记录", {
              userId: existingUserInfo.id,
              phone,
            });
            try {
              // @ts-expect-error - credentials provider type not in AdapterAccount union
              await tdb.insert(accounts).values({
                userId: existingUserInfo.id,
                type: "credentials",
                provider: "SMS",
                providerAccountId: phone,
              });
              console.log("[登录流程] account 记录创建成功", {
                userId: existingUserInfo.id,
                phone,
              });
            } catch (error) {
              // 如果因为主键冲突失败，说明记录已存在（可能是并发情况）
              const errorRecord =
                error && typeof error === "object"
                  ? (error as Record<string, unknown>)
                  : {};
              const message =
                typeof errorRecord.message === "string"
                  ? errorRecord.message
                  : "";
              if (
                message.includes("UNIQUE constraint") ||
                errorRecord.code === "SQLITE_CONSTRAINT_UNIQUE"
              ) {
                console.log("[登录流程] account 记录已存在（并发情况）", {
                  userId: existingUserInfo.id,
                  phone,
                });
              } else {
                console.error("[登录流程] 创建 account 记录失败", {
                  error,
                  userId: existingUserInfo.id,
                  phone,
                });
                throw error;
              }
            }
          }

          try {
            await mergeByPhone(c.env.DB, c.env.KV, existingUserInfo.id, phone);
          } catch {
            return null;
          }

          const userData = {
            id: existingUserInfo.id,
            name:
              existingUser?.name || existingUserInfo.nickname || genNickname(),
            phone,
          };
          console.log("[登录流程] 返回现有用户（从 userInfoTable）", {
            userId: userData.id,
            userName: userData.name,
            phone: userData.phone,
          });
          return userData;
        }

        // 如果都不存在，创建新用户（DrizzleAdapter 会自动创建 user 和 account）
        console.log("[登录流程] 未找到任何现有记录，创建新用户", { phone });
        const newUser = { id: crypto.randomUUID(), name: genNickname(), phone };
        console.log("[登录流程] 创建新用户", {
          userId: newUser.id,
          userName: newUser.name,
          phone: newUser.phone,
        });
        return newUser;
      },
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

  if (!userExists) {
    console.log("用户不存在，创建用户:", id);
    await db(c.env.DB)
      .insert(users)
      .values({
        id,
        name: authUser.user?.name || authUser.token?.name || genNickname(),
      })
      .onConflictDoNothing();
  }

  const phone = (authUser.token?.phone ?? null) as string | null;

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
        phone,
        meta: isAutoNickname ? { auto_nickname: true } : null,
        preferred_store_id: preferredStoreId,
        preferred_locale: localeCode ?? null,
      })
      .returning();

    if (userInfo)
      injectCrossDataToCtx(c, {
        UserInfo: {
          phone,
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
