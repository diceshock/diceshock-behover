import type { Database } from "@lib/db";
import dbFactory, {
  accounts,
  sessions,
  userCredentialsTable,
  userInfoTable,
  users,
} from "@lib/db";
import { and, eq, sql } from "drizzle-orm";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";

const accountMergeAssertions = sqliteTable("account_merge_assertions", {
  ok: integer("ok").notNull(),
});

export type ManagedRole = "customer" | "member" | "host" | "staff" | "admin";

/**
 * Unified role change: bump auth_version, delete old sessions, and for
 * privileged grants also revoke password + non-SMS OAuth credentials.
 */
export function roleChangeStatements(
  db: Database,
  userId: string,
  role: ManagedRole,
) {
  const privileged = role === "admin" || role === "staff";
  return [
    db
      .update(users)
      .set({
        role,
        auth_version: sql`${users.auth_version} + 1`,
      })
      .where(eq(users.id, userId)),
    db.delete(sessions).where(eq(sessions.userId, userId)),
    ...(privileged
      ? [
          db
            .delete(userCredentialsTable)
            .where(eq(userCredentialsTable.user_id, userId)),
          db
            .delete(accounts)
            .where(
              and(
                eq(accounts.userId, userId),
                sql`${accounts.provider} <> 'SMS'`,
              ),
            ),
        ]
      : []),
  ];
}

export function adminGrantStatements(db: Database, userId: string) {
  const notAlreadyAdmin = sql`EXISTS (
    SELECT 1 FROM "user" WHERE id = ${userId} AND role <> 'admin'
  )`;
  return [
    // Revocations run before the role update and only when this transaction
    // actually promotes a non-admin. Repeated whitelist logins are no-ops.
    db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), notAlreadyAdmin)),
    db
      .delete(userCredentialsTable)
      .where(and(eq(userCredentialsTable.user_id, userId), notAlreadyAdmin)),
    db
      .delete(accounts)
      .where(
        and(
          eq(accounts.userId, userId),
          sql`${accounts.provider} <> 'SMS'`,
          notAlreadyAdmin,
        ),
      ),
    db
      .update(users)
      .set({
        role: "admin",
        auth_version: sql`${users.auth_version} + 1`,
      })
      .where(and(eq(users.id, userId), sql`${users.role} <> 'admin'`))
      .returning({ auth_version: users.auth_version }),
  ];
}

/**
 * addAdminPhone elevation: verify at execution time that the verified phone
 * still uniquely belongs to the target before granting admin.
 */
export async function grantAdminRole(
  DB: D1Database,
  userId: string,
  phone: string,
) {
  const d = dbFactory(DB);
  const phoneOwnsTarget = sql`CASE WHEN
    EXISTS (
      SELECT 1 FROM user_info ui JOIN "user" u ON u.id = ui.id
      WHERE ui.id = ${userId} AND ui.phone = ${phone} AND u.disabled = 0
    )
    AND NOT EXISTS (
      SELECT 1 FROM user_info o JOIN "user" ou ON ou.id = o.id
      WHERE o.phone = ${phone} AND o.id <> ${userId} AND ou.disabled = 0
    )
    AND NOT EXISTS (
      SELECT 1 FROM account sa JOIN "user" su ON su.id = sa.userId
      WHERE sa.provider = 'SMS' AND sa.providerAccountId = ${phone}
        AND sa.userId <> ${userId} AND su.disabled = 0
    )
    THEN 1 ELSE 0 END`;
  const statements = [
    d.insert(accountMergeAssertions).values({ ok: phoneOwnsTarget }),
    ...adminGrantStatements(d, userId),
  ];
  await d.batch(statements as unknown as Parameters<typeof d.batch>[0]);
}

export async function setUserRole(
  DB: D1Database,
  userId: string,
  role: ManagedRole,
) {
  const d = dbFactory(DB);
  const statements = roleChangeStatements(d, userId, role);
  await d.batch(statements as unknown as Parameters<typeof d.batch>[0]);
}

export function statusChangeStatements(
  db: Database,
  userId: string,
  disabled: boolean,
) {
  return [
    db
      .update(users)
      .set({
        disabled,
        auth_version: sql`${users.auth_version} + 1`,
      })
      .where(eq(users.id, userId)),
    db.delete(sessions).where(eq(sessions.userId, userId)),
  ];
}

export async function setUserDisabled(
  DB: D1Database,
  userId: string,
  disabled: boolean,
) {
  const d = dbFactory(DB);
  const statements = statusChangeStatements(d, userId, disabled);
  await d.batch(statements as unknown as Parameters<typeof d.batch>[0]);
}

/**
 * Non-phone profile edits: actor and target authority are asserted in the same
 * D1 batch as the name/nickname writes.
 */
export async function updateUserProfileAtomic(
  db: Database,
  input: {
    actorId: string;
    actorRole: string;
    actorVersion?: number;
    targetId: string;
    targetRole: string;
    targetVersion: number;
    name?: string;
    nickname?: string;
  },
) {
  if (typeof input.actorVersion !== "number")
    throw new Error("缺少认证版本，请重新登录");
  const actorIsAdmin = input.actorRole === "admin";
  const actorRoleCondition = actorIsAdmin
    ? sql`a.role = 'admin'`
    : sql`a.role = 'staff'`;
  const targetPrivileged =
    input.targetRole === "admin" || input.targetRole === "staff";
  const gateOk = sql`CASE WHEN
    EXISTS (
      SELECT 1 FROM "user" a WHERE a.id = ${input.actorId}
        AND a.disabled = 0 AND a.auth_version = ${input.actorVersion}
        AND ${actorRoleCondition}
        AND (${actorIsAdmin} OR ${!targetPrivileged})
    )
    AND EXISTS (
      SELECT 1 FROM "user" t WHERE t.id = ${input.targetId}
        AND t.disabled = 0 AND t.role = ${input.targetRole}
        AND t.auth_version = ${input.targetVersion}
    )
  THEN 1 ELSE 0 END`;
  const statements: unknown[] = [
    db.insert(accountMergeAssertions).values({ ok: gateOk }),
  ];
  if (input.name)
    statements.push(
      db
        .update(users)
        .set({ name: input.name })
        .where(eq(users.id, input.targetId)),
    );
  if (input.nickname)
    statements.push(
      db
        .update(userInfoTable)
        .set({ nickname: input.nickname })
        .where(eq(userInfoTable.id, input.targetId)),
    );
  statements.push(db.delete(accountMergeAssertions));
  await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
}
