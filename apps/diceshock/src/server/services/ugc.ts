import { accounts, drizzle } from "@lib/db";
import { hasRole } from "@/server/apis/wechat/graphql/permissions";
import type { GQLContext } from "@/server/graphql/context";
import { validationError } from "@/server/graphql/errors";
import { msgSecCheck } from "@/server/providers/wechatMiniapp";

export const UGC_LIMITS = {
  title: 100,
  content: 2000,
  nickname: 30,
} as const;

/**
 * Public UGC gate. Production must have miniapp credentials configured and a
 * WeChat openid on the account; otherwise public text is rejected. Local/test
 * environments without credentials keep working with a warning.
 */
export async function assertPublicText(
  ctx: GQLContext,
  texts: Array<string | null | undefined>,
  field = "content",
): Promise<void> {
  const content = texts
    .map((text) => text?.trim())
    .filter((text): text is string => !!text)
    .join("\n")
    .trim();
  if (!content) return;

  if (!ctx.env.DS_WECHAT_MINI_APP_ID || !ctx.env.DS_WECHAT_MINI_APP_SECRET) {
    console.warn("[ugc] content check skipped: miniapp credentials missing");
    return;
  }

  const userId = ctx.userId;
  if (!userId) throw validationError(field, "请先登录");

  const account = await ctx.db
    .select({ openId: accounts.providerAccountId })
    .from(accounts)
    .where(
      drizzle.and(
        drizzle.eq(accounts.userId, userId),
        drizzle.like(accounts.provider, "wechat-miniapp:%"),
      ),
    )
    .get();

  if (!account?.openId) {
    if (hasRole(ctx.role, "staff")) return;
    throw validationError(field, "请先在小程序内登录后再发布公开内容");
  }

  let result: Awaited<ReturnType<typeof msgSecCheck>>;
  try {
    result = await msgSecCheck(ctx.env, account.openId, content);
  } catch (error) {
    console.error("[ugc] content check failed", error);
    throw validationError(field, "内容审核暂时不可用，请稍后重试");
  }

  if (result === "pass") return;
  if (result === "review")
    throw validationError(field, "内容需要人工审核，请稍后联系门店");
  throw validationError(field, "内容包含不适合展示的信息，请修改后重试");
}
