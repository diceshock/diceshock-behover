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

type UgcEnv = GQLContext["env"] & {
  /**
   * Explicit review switch. `skip` allows publishing without WeChat review and
   * must only be set in local/test configs; any other value (or absence)
   * enforces review.
   */
  UGC_REVIEW_MODE?: string;
};

function isLoopbackAuthUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const { hostname } = new URL(raw);
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "0.0.0.0" ||
      hostname === "::1" ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

/**
 * Whether content review may be skipped without WeChat credentials.
 * Requires either an explicit `UGC_REVIEW_MODE=skip` or a local dev origin;
 * production/staging (real AUTH_URL, no switch) never skips (P1-04).
 */
function canSkipReview(env: UgcEnv): boolean {
  const mode = env.UGC_REVIEW_MODE?.trim().toLowerCase();
  if (mode === "skip") return true;
  if (mode) return false;
  return isLoopbackAuthUrl(String(env.AUTH_URL ?? ""));
}

/**
 * Public UGC gate. Production must have miniapp credentials configured and a
 * WeChat openid on the account; otherwise public text is rejected. Only an
 * explicit local/test opt-in may skip review. Web accounts without a miniapp
 * openid cannot publish public text (staff excepted); they can still log in
 * and use the miniapp to publish once bound.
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

  const env = ctx.env as UgcEnv;
  if (!env.DS_WECHAT_MINI_APP_ID || !env.DS_WECHAT_MINI_APP_SECRET) {
    if (canSkipReview(env)) {
      console.warn("[ugc] content check skipped: explicit local/test mode");
      return;
    }
    console.error(
      "[ugc] content check unavailable: miniapp credentials missing",
    );
    throw validationError(field, "内容审核暂时不可用，请稍后重试");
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
    result = await msgSecCheck(env, account.openId, content);
  } catch (error) {
    console.error("[ugc] content check failed", error);
    throw validationError(field, "内容审核暂时不可用，请稍后重试");
  }

  if (result === "pass") return;
  if (result === "review")
    throw validationError(field, "内容需要人工审核，请稍后联系门店");
  throw validationError(field, "内容包含不适合展示的信息，请修改后重试");
}
