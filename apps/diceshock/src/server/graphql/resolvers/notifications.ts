import dbFactory, { drizzle, userNotificationsTable } from "@lib/db";
import { z } from "zod/v4";
import type { GQLContext } from "../context";
import { requireAuth } from "../guards";
import type { ResolverMap } from "../schema";
import { zodToGraphQLError } from "../validate";

type NotificationRow = typeof userNotificationsTable.$inferSelect;

type NotificationInput = {
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
};

/** Persist an in-app notification for one user. Callers treat failures as non-fatal. */
export async function notifyUser(
  tdb: ReturnType<typeof dbFactory>,
  userId: string,
  input: NotificationInput,
): Promise<void> {
  await tdb.insert(userNotificationsTable).values({
    user_id: userId,
    type: input.type,
    title: input.title,
    body: input.body ?? null,
    link: input.link ?? null,
  });
}

/** Best-effort notification; failures are logged instead of swallowed. */
export async function notifyUserSafe(
  tdb: ReturnType<typeof dbFactory>,
  userId: string,
  input: NotificationInput,
  meta: { activeId?: string } = {},
): Promise<void> {
  try {
    await notifyUser(tdb, userId, input);
  } catch (error) {
    console.error("[notifications] insert failed", {
      type: input.type,
      userId,
      activeId: meta.activeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
function toGqlNotification(row: NotificationRow) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body ?? null,
    link: row.link ?? null,
    readAt: row.read_at ? row.read_at.toISOString() : null,
    createdAt: row.create_at
      ? row.create_at.toISOString()
      : new Date().toISOString(),
  };
}

const listSchema = z.object({
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(50).default(20),
});

const markSchema = z.object({
  ids: z.array(z.string().min(1)).max(100).nullable().optional(),
});

export const notificationResolvers: ResolverMap = {
  Query: {
    async myNotifications(_source: unknown, args: unknown, ctx: GQLContext) {
      requireAuth(ctx);
      const input = zodToGraphQLError(listSchema, args);
      const tdb = dbFactory(ctx.env.DB);
      const rows = await tdb.query.userNotificationsTable.findMany({
        where: (n, { eq }) => eq(n.user_id, ctx.userId),
        orderBy: (n, { desc }) => desc(n.create_at),
        limit: input.limit,
        offset: input.offset,
      });
      return rows.map(toGqlNotification);
    },
    async notificationUnreadCount(
      _source: unknown,
      _args: unknown,
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const tdb = dbFactory(ctx.env.DB);
      const [row] = await tdb
        .select({ count: drizzle.count(userNotificationsTable.id) })
        .from(userNotificationsTable)
        .where(
          drizzle.and(
            drizzle.eq(userNotificationsTable.user_id, ctx.userId),
            drizzle.isNull(userNotificationsTable.read_at),
          ),
        );
      return row?.count ?? 0;
    },
  },
  Mutation: {
    async markNotificationsRead(
      _source: unknown,
      args: unknown,
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(markSchema, args);
      if (!input.ids || input.ids.length === 0) return { success: true };
      // A JSON array keeps the parameter count fixed; binding up to 100 ids
      // plus user and timestamp would exceed the D1 100-bound-parameter cap.
      await ctx.env.DB.prepare(
        `UPDATE user_notifications
         SET read_at = ?
         WHERE user_id = ?
           AND id IN (SELECT value FROM json_each(?))`,
      )
        .bind(Date.now(), ctx.userId, JSON.stringify(input.ids))
        .run();
      return { success: true };
    },
    async markAllNotificationsRead(
      _source: unknown,
      _args: unknown,
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const tdb = dbFactory(ctx.env.DB);
      await tdb
        .update(userNotificationsTable)
        .set({ read_at: new Date() })
        .where(
          drizzle.and(
            drizzle.eq(userNotificationsTable.user_id, ctx.userId),
            drizzle.isNull(userNotificationsTable.read_at),
          ),
        );
      return { success: true };
    },
  },
};
