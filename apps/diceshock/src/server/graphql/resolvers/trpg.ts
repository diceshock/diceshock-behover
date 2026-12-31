import { trpgRegistrations, trpgSessions, userInfoTable, users } from "@lib/db";
import { and, asc, eq, or, sql } from "drizzle-orm";
import { z } from "zod/v4";
import { assertPublicText } from "@/server/services/ugc";
import {
  bookingAction,
  sessionAction,
  sessionInput,
  trpgId,
  trpgOffset,
  trpgReason,
  trpgRevision,
} from "@/shared/trpg/validation";
import { cfImageUrl } from "@/shared/utils/cfImage";
import * as access from "../../services/trpg/access";
import * as queries from "../../services/trpg/queries";
import * as registrations from "../../services/trpg/registrations";
import * as sessions from "../../services/trpg/sessions";
import type { GQLContext } from "../context";
import { requireAuth } from "../guards";
import type { ResolverMap } from "../schema";
import { zodToGraphQLError as parse } from "../validate";
import { notifyUserSafe } from "./notifications";

async function loadActor(ctx: GQLContext) {
  requireAuth(ctx);
  const current = await access.operator(ctx.db, ctx.userId);
  // Authorization must use the authenticated token version, never the latest
  // version reread from the database after authentication.
  return { ...current, auth_version: ctx.authVersion ?? -1 };
}

type TrpgActor = Awaited<ReturnType<typeof loadActor>>;
// Cache the actor lookup for one GraphQL request only. The WeakMap key is the
// per-request context object, so different users/requests never share it.
const actorsByRequest = new WeakMap<GQLContext, Promise<TrpgActor>>();

function actor(ctx: GQLContext): Promise<TrpgActor> {
  let cached = actorsByRequest.get(ctx);
  if (!cached) {
    cached = loadActor(ctx);
    actorsByRequest.set(ctx, cached);
  }
  return cached;
}

type BookingWaiter = {
  resolve: (booking: queries.PersonalBooking | null) => void;
  reject: (error: unknown) => void;
};

type BookingQueue = {
  ids: Set<string>;
  waiters: Map<string, BookingWaiter[]>;
  scheduled: boolean;
};

const bookingQueuesByRequest = new WeakMap<GQLContext, BookingQueue>();

function loadBooking(
  ctx: GQLContext,
  sessionId: string,
): Promise<queries.PersonalBooking | null> {
  if (!ctx.userId) return Promise.resolve(null);
  let queue = bookingQueuesByRequest.get(ctx);
  if (!queue) {
    queue = { ids: new Set(), waiters: new Map(), scheduled: false };
    bookingQueuesByRequest.set(ctx, queue);
  }
  const activeQueue = queue;
  return new Promise((resolve, reject) => {
    const waiters = activeQueue.waiters.get(sessionId);
    if (waiters) waiters.push({ resolve, reject });
    else activeQueue.waiters.set(sessionId, [{ resolve, reject }]);
    activeQueue.ids.add(sessionId);
    if (activeQueue.scheduled) return;
    activeQueue.scheduled = true;
    queueMicrotask(() => {
      void flushBookings(ctx, activeQueue);
    });
  });
}

async function flushBookings(ctx: GQLContext, queue: BookingQueue) {
  bookingQueuesByRequest.delete(ctx);
  const userId = ctx.userId;
  try {
    if (!userId) throw new Error("Authentication required");
    // Validates disabled/deleted accounts even when the page has no bookings.
    await actor(ctx);
    const bookings = await queries.personalBookings(
      ctx.db,
      [...queue.ids],
      userId,
    );
    for (const [sessionId, waiters] of queue.waiters) {
      const booking = bookings.get(sessionId) ?? null;
      for (const waiter of waiters) waiter.resolve(booking);
    }
  } catch (error) {
    for (const waiters of queue.waiters.values()) {
      for (const waiter of waiters) waiter.reject(error);
    }
  }
}
const idInput = z.object({ id: trpgId });
const storeInput = z.object({ storeId: trpgId });
const filters = z.object({
  storeId: trpgId.nullish(),
  offset: trpgOffset,
  date: z.iso.date().nullish(),
  rule: z.string().max(40).nullish(),
  tag: z.string().max(20).nullish(),
  available: z.boolean().nullish(),
  dateFrom: z.iso.date().nullish(),
  dateTo: z.iso.date().nullish(),
  status: z
    .enum(["pending", "returned", "published", "cancelled", "completed"])
    .nullish(),
  unscheduled: z.boolean().nullish(),
  hostId: trpgId.nullish(),
});
const ok = () => ({ success: true });
export const trpgResolvers: ResolverMap = {
  Query: {
    trpgStores: async (_source, args, ctx) =>
      queries.listStores(ctx.db, args.managed ? await actor(ctx) : undefined),
    trpgSessions: async (_source, args, ctx) => {
      const input = parse(filters, args.filters ?? {});
      return queries.listSessions(
        ctx.db,
        {
          offset: input.offset,
          storeId: input.storeId ?? undefined,
          date: input.date ?? undefined,
          rule: input.rule ?? undefined,
          tag: input.tag ?? undefined,
          available: input.available ?? undefined,
          dateFrom: input.dateFrom ?? undefined,
          dateTo: input.dateTo ?? undefined,
          status: input.status ?? undefined,
          unscheduled: input.unscheduled ?? undefined,
          hostId: input.hostId ?? undefined,
        },
        args.managed ? await actor(ctx) : undefined,
      );
    },
    trpgManagedSession: async (_source, args, ctx) => {
      const user = await actor(ctx);
      const row = await queries.findSession(ctx.db, parse(idInput, args).id);
      await queries.roster(ctx.db, row.id, user, 0);
      return queries.present(row, user);
    },
    trpgSession: async (_source, args, ctx) =>
      queries.publicSession(ctx.db, parse(idInput, args).id),
    // 玩家端只需要昵称与头像；手机号和报名备注不对外返回。
    trpgParticipants: async (_source, args, ctx) => {
      const id = parse(idInput, args).id;
      await queries.publicSession(ctx.db, id);
      const rows = await ctx.db
        .select({
          id: users.id,
          nickname: userInfoTable.nickname,
          avatarUrl: userInfoTable.avatar_url,
        })
        .from(trpgRegistrations)
        .innerJoin(users, eq(users.id, trpgRegistrations.userId))
        .innerJoin(userInfoTable, eq(userInfoTable.id, users.id))
        .where(
          and(
            eq(trpgRegistrations.sessionId, id),
            eq(trpgRegistrations.status, "confirmed"),
          ),
        )
        .orderBy(asc(trpgRegistrations.createdAt), asc(trpgRegistrations.id));
      return rows.map((row) => ({
        ...row,
        avatarUrl: row.avatarUrl ? cfImageUrl(row.avatarUrl) : null,
      }));
    },
    trpgTables: async (_source, args, ctx) =>
      queries.listTables(
        ctx.db,
        await actor(ctx),
        parse(storeInput, args).storeId,
      ),
    trpgRoster: async (_source, args, ctx) => {
      const input = parse(idInput.extend({ offset: trpgOffset }), args);
      return queries.roster(ctx.db, input.id, await actor(ctx), input.offset);
    },
    trpgProfile: async (_source, _args, ctx) => {
      const user = await actor(ctx);
      const profile = await ctx.db
        .select({
          id: userInfoTable.id,
          nickname: userInfoTable.nickname,
          avatarUrl: userInfoTable.avatar_url,
          points: sql<number>`coalesce(${userInfoTable.points},0)`,
          balanceCents: sql<number>`(SELECT coalesce(sum(amount),0)
        FROM user_membership_plans WHERE user_id=${user.id} AND plan_type='stored_value')`.mapWith(
            Number,
          ),
        })
        .from(userInfoTable)
        .where(eq(userInfoTable.id, user.id))
        .get();
      return {
        ...profile,
        avatarUrl: profile?.avatarUrl ? cfImageUrl(profile.avatarUrl) : null,
        admin: user.role === "admin",
        canManage: access.canEnterDashboard(user),
        canHost: access.canHostAny(user),
      };
    },
    trpgMyRecords: async (_source, args, ctx) => {
      const user = await actor(ctx);
      const input = parse(
        z.object({ archive: z.boolean().default(false), offset: trpgOffset }),
        args,
      );
      return queries.playerRecords(
        ctx.db,
        user.id,
        input.archive,
        input.offset,
      );
    },
    trpgHosts: async (_source, args, ctx) => {
      const user = await actor(ctx);
      const { storeId } = parse(storeInput, args);
      access.requireReviewer(user, storeId);
      return ctx.db
        .select({
          id: userInfoTable.id,
          uid: userInfoTable.uid,
          nickname: userInfoTable.nickname,
        })
        .from(userInfoTable)
        .innerJoin(users, eq(users.id, userInfoTable.id))
        .where(
          and(
            eq(users.disabled, false),
            or(
              eq(users.role, "admin"),
              sql`EXISTS(SELECT 1 FROM trpg_access a WHERE a.user_id=${users.id}
            AND (a.host=1 OR (a.store_id=${storeId} AND a.staff=1 AND ${users.role}='staff')))`,
            ),
          ),
        )
        .limit(100);
    },
    trpgDirectory: async (_source, args, ctx) => {
      const user = await actor(ctx);
      const input = parse(
        z.object({
          storeId: trpgId.nullish(),
          search: z.string().trim().max(80).default(""),
          hostsOnly: z.boolean().default(false),
          membersOnly: z.boolean().default(false),
          offset: trpgOffset,
        }),
        args,
      );
      return queries.directory(ctx.db, user, input);
    },
    trpgMembers: async (_source, args, ctx) => {
      const user = await actor(ctx);
      const { storeId, search } = parse(
        storeInput.extend({ search: z.string().trim().min(2).max(80) }),
        args,
      );
      access.requireReviewer(user, storeId);
      return ctx.db
        .select({
          id: userInfoTable.id,
          uid: userInfoTable.uid,
          nickname: userInfoTable.nickname,
        })
        .from(userInfoTable)
        .innerJoin(users, eq(users.id, userInfoTable.id))
        .where(
          and(
            eq(users.disabled, false),
            sql`(instr(lower(${userInfoTable.nickname}),lower(${search}))>0 OR instr(lower(${userInfoTable.uid}),lower(${search}))>0 OR ${userInfoTable.phone}=${search})`,
            user.role === "admin"
              ? undefined
              : sql`EXISTS(SELECT 1 FROM trpg_registrations r JOIN trpg_sessions s ON s.id=r.session_id
            WHERE r.user_id=${userInfoTable.id} AND s.store_id=${storeId})`,
          ),
        )
        .limit(20);
    },
    trpgMemberHistory: async (_source, args, ctx) => {
      const user = await actor(ctx);
      const input = parse(
        z.object({
          storeId: trpgId.nullish(),
          userId: trpgId,
          offset: trpgOffset,
        }),
        args,
      );
      access.requireDirectoryReviewer(user);
      return queries.playerRecords(
        ctx.db,
        input.userId,
        true,
        input.offset,
        undefined,
      );
    },
  },
  TrpgSession: {
    booking: async (source, _args, ctx) => {
      if (!ctx.userId) return null;
      return loadBooking(ctx, (source as { id: string }).id);
    },
  },
  Mutation: {
    createTrpgSession: async (_source, args, ctx) =>
      sessions.createSession(
        ctx.db,
        await actor(ctx),
        parse(sessionInput, args.input),
      ),
    resubmitTrpgSession: async (_source, args, ctx) => {
      const input = parse(
        idInput.extend({ revision: trpgRevision, input: sessionInput }),
        args,
      );
      await sessions.resubmitSession(
        ctx.db,
        await actor(ctx),
        input.id,
        input.revision,
        input.input,
      );
      return ok();
    },
    transitionTrpgSession: async (_source, args, ctx) => {
      const input = parse(
        idInput.extend({
          revision: trpgRevision,
          action: sessionAction,
          reason: trpgReason,
        }),
        args,
      );
      await sessions.transition(
        ctx.db,
        await actor(ctx),
        input.id,
        input.revision,
        input.action,
        input.reason,
      );
      return ok();
    },
    scheduleTrpgSession: async (_source, args, ctx) => {
      const input = parse(
        idInput.extend({
          revision: trpgRevision,
          tableId: trpgId,
          startsAt: z.iso.datetime({ offset: true }),
          deadline: z.iso.datetime({ offset: true }),
          storeId: trpgId.nullish(),
        }),
        args,
      );
      await sessions.scheduleSession(
        ctx.db,
        await actor(ctx),
        input.id,
        input.revision,
        input.tableId,
        input.startsAt,
        input.deadline,
        input.storeId,
      );
      return ok();
    },
    joinTrpgSession: async (_source, args, ctx) => {
      const user = await actor(ctx);
      await registrations.joinSession(ctx.db, parse(idInput, args).id, user.id);
      return ok();
    },
    withdrawTrpgRegistration: async (_source, args, ctx) => {
      const user = await actor(ctx);
      await registrations.withdraw(ctx.db, parse(idInput, args).id, user.id);
      return ok();
    },
    reviewTrpgRegistration: async (_source, args, ctx) => {
      const input = parse(
        idInput.extend({
          registrationId: trpgId,
          decision: bookingAction,
          depositConfirmed: z.boolean().default(false),
          reason: trpgReason,
        }),
        args,
      );
      const registration = await ctx.db
        .select({
          userId: trpgRegistrations.userId,
          sessionId: trpgRegistrations.sessionId,
        })
        .from(trpgRegistrations)
        .where(eq(trpgRegistrations.id, input.registrationId))
        .get();
      const sessionRow = registration
        ? await ctx.db
            .select({ title: trpgSessions.title })
            .from(trpgSessions)
            .where(eq(trpgSessions.id, registration.sessionId))
            .get()
        : null;
      await registrations.reviewBooking(
        ctx.db,
        await actor(ctx),
        input.id,
        input.registrationId,
        input.decision,
        input.depositConfirmed,
        input.reason,
      );
      if (registration && input.decision !== "withdraw") {
        await notifyUserSafe(
          ctx.db,
          registration.userId,
          {
            type: "TRPG_REVIEW",
            title: input.decision === "approve" ? "报名已通过" : "报名未通过",
            body: `「${sessionRow?.title ?? "场次"}」${input.reason ? `：${input.reason}` : ""}`,
            link: `/pages/session/index?id=${input.id}`,
          },
          { activeId: input.id },
        );
      }
      return ok();
    },
    setTrpgHost: async (_source, args, ctx) => {
      const input = parse(idInput.extend({ host: z.boolean() }), args);
      await access.setHost(ctx.db, await actor(ctx), input.id, input.host);
      return ok();
    },
    setTrpgMember: async (_source, args, ctx) => {
      const input = parse(idInput.extend({ member: z.boolean() }), args);
      await access.setMember(ctx.db, await actor(ctx), input.id, input.member);
      return ok();
    },
    setTrpgAccess: async (_source, args, ctx) => {
      const input = parse(
        idInput.extend({
          storeId: trpgId,
          staff: z.boolean(),
          host: z.boolean(),
        }),
        args,
      );
      await access.setAccess(ctx.db, await actor(ctx), input);
      return ok();
    },
    // 玩家自助修改展示在玩家名单里的昵称。
    updateTrpgNickname: async (_source, args, ctx) => {
      const user = await actor(ctx);
      const input = parse(
        z.object({ nickname: z.string().trim().min(1).max(30) }),
        args,
      );
      await assertPublicText(ctx, [input.nickname], "nickname");
      await ctx.db
        .update(userInfoTable)
        .set({ nickname: input.nickname })
        .where(eq(userInfoTable.id, user.id));
      return ok();
    },
  },
};
