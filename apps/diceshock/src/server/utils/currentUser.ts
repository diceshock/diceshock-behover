import type { getAuthUser } from "@hono/auth-js";
import db from "@lib/db";
import type { Role } from "@/server/apis/wechat/graphql/permissions";

type AuthUser = Awaited<ReturnType<typeof getAuthUser>>;
type AuthUserLike = {
  token?: { sub?: unknown; authVersion?: unknown } | null;
  user?: { id?: unknown } | null;
} | null;

/**
 * Resolve the signed-in user from the database on every request, so a role
 * change or an account ban takes effect immediately instead of waiting for
 * the (30-day) session token to expire.
 */
export async function currentAccount(
  DB: D1Database,
  authUser: AuthUser | AuthUserLike,
): Promise<{ id: string; role: Role } | null> {
  const tokenSub = (authUser as AuthUserLike)?.token?.sub;
  const sessionUserId = (authUser as AuthUserLike)?.user?.id;
  const id =
    typeof tokenSub === "string"
      ? tokenSub
      : typeof sessionUserId === "string"
        ? sessionUserId
        : null;
  if (!id) return null;

  const account = await db(DB).query.users.findFirst({
    where: (u, { eq: eqOp }) => eqOp(u.id, id),
    columns: { id: true, role: true, disabled: true, auth_version: true },
  });
  if (!account || account.disabled) return null;

  const tokenVersion =
    typeof (authUser as AuthUserLike)?.token?.authVersion === "number"
      ? ((authUser as AuthUserLike)?.token?.authVersion as number)
      : 0;
  if (tokenVersion !== (account.auth_version ?? 0)) return null;

  const role: Role =
    account.role === "admin"
      ? "admin"
      : account.role === "staff"
        ? "staff"
        : "authenticated";
  return { id: account.id, role };
}
