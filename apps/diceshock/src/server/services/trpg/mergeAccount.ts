import type { Database } from "@lib/db";
import {
  sessions as authSessions,
  trpgRegistrations as registrations,
  trpgAccess,
  trpgMail,
  trpgSessions,
  trpgVouchers,
} from "@lib/db";
import { and, eq, like, sql } from "drizzle-orm";

// D1 batch is transactional: preserve the strongest registration before moving
// identity references, and revoke source tokens as part of the same transaction.
export function trpgMergeStatements(
  db: Database,
  source: string,
  target: string,
) {
  return [
    db
      .update(registrations)
      .set({ status: "withdrawn", reason: "账号合并去重" })
      .where(sql`
   ${registrations.userId} IN (${source},${target}) AND ${registrations.status} IN ('interested','pending','confirmed')
   AND EXISTS(SELECT 1 FROM trpg_registrations other WHERE other.session_id=${registrations.sessionId}
    AND other.user_id=CASE WHEN ${registrations.userId}=${source} THEN ${target} ELSE ${source} END
    AND other.status IN ('interested','pending','confirmed')
    AND (CASE other.status WHEN 'confirmed' THEN 3 WHEN 'pending' THEN 2 ELSE 1 END)*2+(other.user_id=${target})
     >(CASE ${registrations.status} WHEN 'confirmed' THEN 3 WHEN 'pending' THEN 2 ELSE 1 END)*2+(${registrations.userId}=${target}))`),
    db
      .update(registrations)
      .set({ userId: target })
      .where(eq(registrations.userId, source)),
    db
      .update(trpgSessions)
      .set({ hostId: target })
      .where(eq(trpgSessions.hostId, source)),
    db
      .insert(trpgAccess)
      .select(
        db
          .select({
            userId: sql<string>`${target}`.as("user_id"),
            storeId: trpgAccess.storeId,
            staff: trpgAccess.staff,
            host: trpgAccess.host,
          })
          .from(trpgAccess)
          .where(eq(trpgAccess.userId, source)),
      )
      .onConflictDoUpdate({
        target: [trpgAccess.userId, trpgAccess.storeId],
        set: {
          staff: sql`max(staff,excluded.staff)`,
          host: sql`max(host,excluded.host)`,
        },
      }),
    db.delete(trpgAccess).where(eq(trpgAccess.userId, source)),
    // Vouchers are paid assets and mail history must remain visible after the
    // source profile is removed. Resolve (user_id, request_id) unique
    // conflicts by re-keying only the conflicting source row, never deleting it.
    db
      .update(trpgVouchers)
      .set({
        requestId: sql`${trpgVouchers.requestId} || ':merged:' || ${trpgVouchers.id}`,
      })
      .where(
        and(
          eq(trpgVouchers.userId, source),
          sql`EXISTS (
            SELECT 1 FROM trpg_vouchers t
            WHERE t.user_id = ${target} AND t.request_id = ${trpgVouchers.requestId}
          )`,
        ),
      ),
    db
      .update(trpgVouchers)
      .set({ userId: target })
      .where(eq(trpgVouchers.userId, source)),
    db
      .update(trpgMail)
      .set({
        requestId: sql`${trpgMail.requestId} || ':merged:' || ${trpgMail.id}`,
      })
      .where(
        and(
          eq(trpgMail.userId, source),
          sql`EXISTS (
            SELECT 1 FROM trpg_mail t
            WHERE t.user_id = ${target} AND t.request_id = ${trpgMail.requestId}
          )`,
        ),
      ),
    db
      .update(trpgMail)
      .set({ userId: target })
      .where(eq(trpgMail.userId, source)),
    db
      .delete(authSessions)
      .where(
        and(
          eq(authSessions.userId, source),
          like(authSessions.sessionToken, "ds-miniapp:%"),
        ),
      ),
  ];
}

export async function mergeTrpgAccount(
  db: Database,
  source: string,
  target: string,
) {
  await db.batch(
    trpgMergeStatements(db, source, target) as unknown as Parameters<
      typeof db.batch
    >[0],
  );
}
