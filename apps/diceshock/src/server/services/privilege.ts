import type { Database } from "@lib/db";
import dbFactory, {
  accounts,
  sessions,
  userCredentialsTable,
  users,
} from "@lib/db";
import { and, eq, sql } from "drizzle-orm";

/**
 * Unified admin elevation: role grant + auth_version bump + old session,
 * password and OAuth revocation in one D1 batch.
 */
export function adminGrantStatements(db: Database, userId: string) {
  return [
    db
      .update(users)
      .set({
        role: "admin",
        auth_version: sql`${users.auth_version} + 1`,
      })
      .where(and(eq(users.id, userId), eq(users.disabled, false))),
    db.delete(sessions).where(eq(sessions.userId, userId)),
    db
      .delete(userCredentialsTable)
      .where(eq(userCredentialsTable.user_id, userId)),
    db
      .delete(accounts)
      .where(
        and(eq(accounts.userId, userId), sql`${accounts.provider} <> 'SMS'`),
      ),
  ];
}

export async function grantAdminRole(DB: D1Database, userId: string) {
  const db = dbFactory(DB);
  await DB.batch(
    // Drizzle query builders are accepted by D1 batch.
    adminGrantStatements(db, userId) as unknown as Parameters<
      typeof DB.batch
    >[0],
  );
}
