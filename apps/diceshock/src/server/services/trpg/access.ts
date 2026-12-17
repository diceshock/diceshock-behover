import type { Database } from "@lib/db";
import {
  sessions,
  storesTable,
  trpgAccess,
  userMembershipPlansTable,
  users,
} from "@lib/db";
import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { forbidden, unauthorized } from "../../graphql/errors";
import { type ManagedRole, roleChangeStatements } from "../privilege";

export async function operator(db: Database, id: string) {
  const user = await db
    .select({
      id: users.id,
      role: users.role,
      auth_version: users.auth_version,
    })
    .from(users)
    .where(and(eq(users.id, id), eq(users.disabled, false)))
    .get();
  if (!user) throw unauthorized("请重新登录");
  const access = await db
    .select()
    .from(trpgAccess)
    .where(eq(trpgAccess.userId, id));
  return { ...user, access };
}
export type Operator = Awaited<ReturnType<typeof operator>>;
export const canEnterDashboard = (actor: Operator) =>
  actor.role === "admin" || actor.role === "staff";
export const canReviewAny = (actor: Operator) =>
  actor.role === "admin" || actor.role === "staff";
export const canReviewSession = canReviewAny;
export const canReview = (actor: Operator, storeId: string | null) =>
  storeId === null
    ? canReviewAny(actor)
    : actor.role === "admin" || actor.role === "staff";
export const canHostAny = (actor: Operator) =>
  canReviewAny(actor) ||
  actor.role === "host" ||
  actor.access.some((a) => a.host);
export const canHost = (actor: Operator, storeId: string | null) =>
  storeId === null
    ? canHostAny(actor)
    : canReview(actor, storeId) ||
      actor.role === "host" ||
      actor.access.some((a) => a.host && a.storeId === storeId);
export function requireDirectoryReviewer(actor: Operator) {
  if (actor.role !== "admin" && actor.role !== "staff")
    throw forbidden("没有会员管理权限");
}

async function fallbackRole(db: Database, id: string) {
  const now = new Date();
  const active = await db
    .select({ id: userMembershipPlansTable.id })
    .from(userMembershipPlansTable)
    .where(
      and(
        eq(userMembershipPlansTable.user_id, id),
        sql`${userMembershipPlansTable.plan_type} <> 'stored_value'`,
        lte(userMembershipPlansTable.start_date, now),
        or(
          isNull(userMembershipPlansTable.end_date),
          gt(userMembershipPlansTable.end_date, now),
        ),
      ),
    )
    .get();
  return active ? ("member" as const) : ("customer" as const);
}

/** Promote an existing account to the member identity, or demote it again. */
export async function setMember(
  db: Database,
  actor: Operator,
  id: string,
  member: boolean,
) {
  requireDirectoryReviewer(actor);
  const target = await operator(db, id);
  if (target.access.some((a) => a.host)) return;
  let nextRole: ManagedRole | undefined;
  if (member && target.role === "customer") nextRole = "member";
  if (!member && target.role === "member") nextRole = "customer";
  if (!nextRole) return;
  const statements: unknown[] = [
    actorGate(db, actor, target, false),
    ...roleChangeStatements(db, id, nextRole),
    db.delete(accessGate),
  ];
  await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
}

const accessGate = sqliteTable("account_merge_assertions", {
  ok: integer("ok").notNull(),
});

function actorGate(
  db: Database,
  actor: Operator,
  target: Operator,
  adminOnly: boolean,
) {
  const roleCondition = adminOnly
    ? sql`a.role = 'admin'`
    : sql`a.role IN ('admin','staff')`;
  return db.insert(accessGate).values({
    ok: sql`CASE WHEN
      EXISTS (
        SELECT 1 FROM "user" a WHERE a.id = ${actor.id}
          AND a.disabled = 0 AND a.auth_version = ${actor.auth_version}
          AND ${roleCondition}
      )
      AND EXISTS (
        SELECT 1 FROM "user" t WHERE t.id = ${target.id}
          AND t.disabled = 0 AND t.role = ${target.role}
      )
    THEN 1 ELSE 0 END`,
  });
}

async function permissionStatements(
  db: Database,
  id: string,
  nextRole?: ManagedRole,
) {
  if (nextRole) return roleChangeStatements(db, id, nextRole);
  return [
    db
      .update(users)
      .set({ auth_version: sql`${users.auth_version} + 1` })
      .where(eq(users.id, id)),
    db.delete(sessions).where(eq(sessions.userId, id)),
  ];
}

export async function setHost(
  db: Database,
  actor: Operator,
  id: string,
  host: boolean,
) {
  if (actor.role !== "admin" && actor.role !== "staff")
    throw forbidden("没有主持权限管理权限");
  const target = await operator(db, id);
  if (
    actor.role === "staff" &&
    (target.role === "admin" || target.role === "staff")
  )
    throw forbidden("不能管理高级账号");

  let nextRole: ManagedRole | undefined;
  const statements: unknown[] = [
    actorGate(
      db,
      actor,
      target,
      target.role === "admin" || target.role === "staff",
    ),
  ];
  if (!host) {
    nextRole =
      target.role === "host"
        ? ((await fallbackRole(db, id)) as ManagedRole)
        : undefined;
    statements.push(
      db
        .update(trpgAccess)
        .set({ host: false })
        .where(eq(trpgAccess.userId, id)),
    );
  } else {
    nextRole =
      target.role === "customer" || target.role === "member"
        ? "host"
        : undefined;
    // Preserve store-specific staff grants while granting host on all stores.
    const storeRows = await db.select({ id: storesTable.id }).from(storesTable);
    for (const store of storeRows) {
      statements.push(
        db
          .insert(trpgAccess)
          .values({
            userId: id,
            storeId: store.id,
            staff: false,
            host: true,
          })
          .onConflictDoUpdate({
            target: [trpgAccess.userId, trpgAccess.storeId],
            set: { host: true },
          }),
      );
    }
  }
  statements.push(...(await permissionStatements(db, id, nextRole)));
  statements.push(db.delete(accessGate));
  await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
}
/**
 * Admin role edit with host-access synchronization in ONE batch. This avoids
 * the previous two-transaction setHost + setUserRole sequence and bumps
 * auth_version exactly once per actual change.
 */
export async function updateUserRoleWithAccess(
  db: Database,
  actorId: string,
  actorRole: string,
  actorVersion: number | undefined,
  id: string,
  nextRole: ManagedRole,
) {
  if (actorRole !== "admin" && actorRole !== "staff")
    throw forbidden("没有角色管理权限");
  if (typeof actorVersion !== "number") throw forbidden("请重新登录");
  const target = await operator(db, id);
  if (
    actorRole !== "admin" &&
    (target.role === "admin" ||
      target.role === "staff" ||
      nextRole === "admin" ||
      nextRole === "staff")
  )
    throw forbidden("不能管理高级账号");
  const requiresAdmin =
    target.role === "admin" ||
    target.role === "staff" ||
    nextRole === "admin" ||
    nextRole === "staff";
  const actorRoleCondition = requiresAdmin
    ? sql`a.role = 'admin'`
    : sql`a.role IN ('admin','staff')`;

  const statements = [];
  const grantHost = nextRole === "host";
  // Downgrading to customer/member removes all independent store-host grants.
  const revokeHost = !grantHost && nextRole !== "staff" && nextRole !== "admin";
  const accessChanged = grantHost
    ? !target.access.every((a) => a.host)
    : revokeHost
      ? target.access.some((a) => a.host)
      : false;
  const roleChanged = target.role !== nextRole;
  if (!accessChanged && !roleChanged) return false;

  statements.push(
    db.insert(accessGate).values({
      ok: sql`CASE WHEN
        EXISTS (
          SELECT 1 FROM "user" a WHERE a.id = ${actorId}
            AND a.disabled = 0 AND a.auth_version = ${actorVersion}
            AND ${actorRoleCondition}
        )
        AND EXISTS (
          SELECT 1 FROM "user" t WHERE t.id = ${id}
            AND t.disabled = 0 AND t.role = ${target.role}
        )
      THEN 1 ELSE 0 END`,
    }),
  );
  if (grantHost) {
    const storeRows = await db.select({ id: storesTable.id }).from(storesTable);
    for (const store of storeRows) {
      statements.push(
        db
          .insert(trpgAccess)
          .values({
            userId: id,
            storeId: store.id,
            staff: false,
            host: true,
          })
          .onConflictDoUpdate({
            target: [trpgAccess.userId, trpgAccess.storeId],
            set: { host: true },
          }),
      );
    }
  } else if (revokeHost) {
    statements.push(
      db
        .update(trpgAccess)
        .set({ host: false })
        .where(eq(trpgAccess.userId, id)),
    );
  }
  if (roleChanged) {
    statements.push(...roleChangeStatements(db, id, nextRole));
  } else if (accessChanged) {
    statements.push(...(await permissionStatements(db, id, undefined)));
  }
  statements.push(db.delete(accessGate));
  await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
  return true;
}

export function requireHost(actor: Operator, storeId: string | null) {
  if (!canHost(actor, storeId)) throw forbidden("没有该门店的主持权限");
}
export function requireAnyHost(actor: Operator) {
  if (!canHostAny(actor)) throw forbidden("没有主持权限");
}
export function requireAnyReviewer(actor: Operator) {
  if (!canReviewAny(actor)) throw forbidden("没有审核权限");
}
export function requireSessionReviewer(actor: Operator) {
  if (!canReviewSession(actor)) throw forbidden("没有场次审核权限");
}
export function requireReviewer(actor: Operator, storeId: string | null) {
  if (!canReview(actor, storeId)) throw forbidden("没有该门店的审核权限");
}
export async function setAccess(
  db: Database,
  actor: Operator,
  input: { id: string; storeId: string; staff: boolean; host: boolean },
) {
  if (actor.role !== "admin") throw forbidden("仅管理员可修改权限");
  const target = await operator(db, input.id);
  if (input.staff && target.role !== "staff")
    throw forbidden("请先在用户管理中将该账号设为店长");
  const store = await db
    .select()
    .from(storesTable)
    .where(and(eq(storesTable.id, input.storeId), eq(storesTable.is_active, 1)))
    .get();
  if (!store) throw forbidden("门店不可用");
  const fallback = (await fallbackRole(db, input.id)) as ManagedRole;
  const roleExpression = input.host
    ? sql`CASE WHEN ${users.role} IN ('customer','member') THEN 'host' ELSE ${users.role} END`
    : sql`CASE WHEN ${users.role} = 'host' AND NOT EXISTS (
        SELECT 1 FROM trpg_access WHERE user_id = ${input.id} AND host = 1
      ) THEN ${fallback} ELSE ${users.role} END`;
  const statements: unknown[] = [
    actorGate(db, actor, target, true),
    db
      .insert(trpgAccess)
      .values({
        userId: input.id,
        storeId: input.storeId,
        staff: input.staff,
        host: input.host,
      })
      .onConflictDoUpdate({
        target: [trpgAccess.userId, trpgAccess.storeId],
        set: { staff: input.staff, host: input.host },
      }),
    // Access changed: bump once and revoke sessions. Role is derived inside
    // the same batch from the post-update host rows, so concurrent removal of
    // the last two store grants cannot leave a global host role behind.
    db
      .update(users)
      .set({
        role: roleExpression,
        auth_version: sql`${users.auth_version} + 1`,
      })
      .where(eq(users.id, input.id)),
    db.delete(sessions).where(eq(sessions.userId, input.id)),
    db.delete(accessGate),
  ];
  await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
}
