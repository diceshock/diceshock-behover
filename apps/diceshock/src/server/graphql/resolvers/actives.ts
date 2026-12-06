import dbFactory, {
  accounts,
  activeRegistrationsTable,
  activesTable,
  drizzle,
  userInfoTable,
} from "@lib/db";
import { z } from "zod/v4";
import { hasRole } from "@/server/apis/wechat/graphql/permissions";
import { msgSecCheck } from "@/server/providers/wechatMiniapp";
import { cfImageUrl } from "@/shared/utils/cfImage";
import type { GQLContext } from "../context";
import { notFound, validationError } from "../errors";
import { requireAuth, requireOwner, requireStaff } from "../guards";
import { zodToGraphQLError } from "../validate";
import { gameStockAtStore } from "./inventory";
import { notifyUser } from "./notifications";

const PLAYER_ACTIVE_LIMIT = 3;
const ACTIVE_MAX_DAYS_AHEAD = 90;
const MAHJONG_FORMATS = ["东风", "半庄"] as const;

/** Calendar date in the store timezone (UTC+8). */
function storeToday(): string {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00+08:00`) + days * 86400000)
    .toISOString()
    .slice(0, 10);
}

function validatePlayerDate(date: string): void {
  const today = storeToday();
  if (date < today) throw validationError("date", "不能发起过去的局");
  if (date > addDays(today, ACTIVE_MAX_DAYS_AHEAD))
    throw validationError("date", `最多提前 ${ACTIVE_MAX_DAYS_AHEAD} 天发起`);
}

/**
 * Player-facing content check. Skipped in local dev (no miniapp credentials)
 * and when the account has no WeChat openid; WeChat API failures fail open so
 * an outage cannot block group creation, while risky results fail closed.
 */
async function assertUserContent(
  ctx: GQLContext,
  texts: Array<string | null | undefined>,
): Promise<void> {
  const content = texts
    .filter((text): text is string => !!text && text.trim().length > 0)
    .join("\n")
    .trim();
  if (!content || !ctx.userId) return;
  if (!ctx.env.DS_WECHAT_MINI_APP_ID || !ctx.env.DS_WECHAT_MINI_APP_SECRET) {
    console.warn(
      "[actives] content check skipped: miniapp credentials missing",
    );
    return;
  }
  const account = await ctx.db
    .select({ openId: accounts.providerAccountId })
    .from(accounts)
    .where(
      drizzle.and(
        drizzle.eq(accounts.userId, ctx.userId),
        drizzle.like(accounts.provider, "wechat-miniapp:%"),
      ),
    )
    .get();
  if (!account?.openId) return;
  const safe = await msgSecCheck(ctx.env, account.openId, content).catch(
    (error) => {
      console.warn("[actives] content check unavailable, allowing", error);
      return true;
    },
  );
  if (!safe)
    throw validationError("content", "内容包含不适合展示的信息，请修改后重试");
}

// ─── Zod Schemas ──────────────────────────────────────────────────────────

const createActiveSchema = z.object({
  title: z.string().min(1).max(100),
  kind: z.enum(["board", "mahjong"]).default("board"),
  format: z.string().trim().max(10).nullish(),
  boardGameId: z.string().optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD"),
  time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "Time must be HH:mm")
    .optional(),
  maxPlayers: z.number().int().min(2).max(100),
  content: z.string().optional(),
  isGame: z.boolean().default(true),
  storeId: z.string().optional(),
});

const joinActiveSchema = z.object({
  activeId: z.string().min(1),
  isWatching: z.boolean().default(false),
});

const leaveActiveSchema = z.object({
  activeId: z.string().min(1),
});

const updateActiveSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(100).optional(),
  format: z.string().trim().max(10).nullish(),
  boardGameId: z.string().nullable().optional(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
    .optional(),
  time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "Time must be HH:mm")
    .nullable()
    .optional(),
  maxPlayers: z.number().int().min(2).max(100).optional(),
  content: z.string().nullable().optional(),
  isGame: z.boolean().optional(),
});

const removeActiveSchema = z.object({
  id: z.string().min(1),
});

const removeRegistrationSchema = z.object({
  registrationId: z.string().min(1),
});

const batchRemoveSchema = z.object({
  ids: z.array(z.string().min(1)).min(1),
});

const activeParticipantsSchema = z.object({
  activeId: z.string().min(1),
});

const activeListSchema = z.object({
  storeId: z.string().nullish(),
  showExpired: z.boolean().optional(),
  dateRange: z.enum(["TODAY", "WEEK", "MONTH", "YEAR"]).nullish(),
  kind: z.enum(["board", "mahjong"]).nullish(),
  pagination: z
    .object({
      cursor: z.string().nullish(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .nullish(),
});

// ─── Field Mappers ────────────────────────────────────────────────────────

function toGqlRegistration(
  reg: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: reg.id,
    activeId: reg.active_id ?? reg.activeId,
    userId: reg.user_id ?? reg.userId,
    isWatching: Boolean(reg.is_watching ?? reg.isWatching ?? false),
    nickname: (reg.nickname as string | undefined) ?? null,
    avatarUrl: reg.avatarUrl
      ? cfImageUrl(String(reg.avatarUrl))
      : reg.avatar_url
        ? cfImageUrl(String(reg.avatar_url))
        : null,
    uid: (reg.uid as string | undefined) ?? null,
    createdAt: reg.create_at
      ? new Date(reg.create_at as number).toISOString()
      : null,
  };
}

function boardGameCoverUrl(content: unknown): string | null {
  if (!content || typeof content !== "object") return null;
  const col = content as { sch_cover_url?: unknown; eng_cover_url?: unknown };
  if (typeof col.sch_cover_url === "string" && col.sch_cover_url)
    return col.sch_cover_url;
  if (typeof col.eng_cover_url === "string" && col.eng_cover_url)
    return col.eng_cover_url;
  return null;
}

function toGqlBoardGame(
  row: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!row) return null;
  return {
    id: row.id,
    schName: row.sch_name ?? row.schName ?? null,
    engName: row.eng_name ?? row.engName ?? null,
    gstoneId: row.gstone_id ?? row.gstoneId ?? null,
    gstoneRating: row.gstone_rating ?? row.gstoneRating ?? null,
    category: row.category ? JSON.stringify(row.category) : null,
    mode: row.mode ? JSON.stringify(row.mode) : null,
    playerNum: row.player_num ? JSON.stringify(row.player_num) : null,
    bestPlayerNum: row.best_player_num
      ? JSON.stringify(row.best_player_num)
      : null,
    content: row.content ? JSON.stringify(row.content) : null,
    coverUrl: boardGameCoverUrl(row.content),
    stock: null,
    stocks: [],
    removeDate: row.removeDate
      ? new Date(row.removeDate as number).toISOString()
      : null,
  };
}

function toGqlActive(row: Record<string, unknown>): Record<string, unknown> {
  const registrations = row.registrations as
    | Record<string, unknown>[]
    | undefined;
  const boardGame = toGqlBoardGame(
    row.boardGame as Record<string, unknown> | null | undefined,
  );
  const creatorRow = row.creator as Record<string, unknown> | null | undefined;
  const creatorInfo = creatorRow?.userInfo as
    | Record<string, unknown>
    | null
    | undefined;
  // Public API: never expose account names or roles, only a display identity.
  const creator = creatorRow
    ? {
        id: creatorRow.id,
        nickname:
          (typeof creatorInfo?.nickname === "string" && creatorInfo.nickname) ||
          (typeof creatorRow.name === "string" && creatorRow.name) ||
          "玩家",
        avatarUrl:
          (typeof creatorInfo?.avatar_url === "string" &&
            creatorInfo.avatar_url) ||
          (typeof creatorRow.image === "string" && creatorRow.image) ||
          null,
      }
    : null;
  const isOfficial =
    creatorRow?.role === "staff" || creatorRow?.role === "admin";
  return {
    id: row.id,
    creatorId: row.creator_id ?? row.creatorId,
    creator,
    isOfficial,
    title: row.title,
    kind: row.game_kind ?? row.kind ?? "board",
    format: row.format ?? null,
    boardGameId: row.board_game_id ?? row.boardGameId ?? null,
    boardGame,
    boardGames: boardGame ? [boardGame] : [],
    storeId: row.store_id ?? row.storeId ?? null,
    date: row.date,
    time: row.time ?? null,
    maxPlayers: row.max_players ?? row.maxPlayers,
    content: row.content ?? null,
    isGame: Boolean(row.is_game ?? row.isGame ?? true),
    isSystemRecommended: Boolean(
      row.is_system_recommended ?? row.isSystemRecommended ?? false,
    ),
    registrations: registrations
      ? registrations.map((r) => toGqlRegistration(r))
      : [],
    hiddenAt: row.hidden_at
      ? new Date(row.hidden_at as number).toISOString()
      : null,
    hiddenReason: (row.hidden_reason as string | null | undefined) ?? null,
    createdAt: row.create_at
      ? new Date(row.create_at as number).toISOString()
      : null,
    updatedAt: row.update_at
      ? new Date(row.update_at as number).toISOString()
      : null,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────

type EnvWithPubSub = GQLContext["env"] & {
  PUBSUB: DurableObjectNamespace;
};

function envWithPubSub(ctx: GQLContext): EnvWithPubSub {
  return ctx.env as EnvWithPubSub;
}

async function fetchActive(
  tdb: ReturnType<typeof dbFactory>,
  id: string,
): Promise<Record<string, unknown> | null> {
  const row = await tdb.query.activesTable.findFirst({
    where: (a, { eq }) => eq(a.id, id),
    with: {
      boardGame: true,
      creator: {
        columns: { id: true, name: true, image: true, role: true },
        with: { userInfo: { columns: { nickname: true, avatar_url: true } } },
      },
      registrations: {
        columns: {
          id: true,
          active_id: true,
          user_id: true,
          is_watching: true,
          create_at: true,
        },
      },
    },
  });
  return (row as Record<string, unknown> | null) ?? null;
}

async function fetchActiveOrThrow(
  tdb: ReturnType<typeof dbFactory>,
  id: string,
): Promise<Record<string, unknown>> {
  const active = await fetchActive(tdb, id);
  if (!active) throw notFound("约局不存在或已下架");
  return active;
}

/**
 * Public lists show each player's nickname and avatar; profiles are loaded in
 * one query and merged into the registrations before they hit the schema.
 */
async function withRegistrantProfiles(
  tdb: ReturnType<typeof dbFactory>,
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const userIds = new Set<string>();
  for (const row of rows) {
    const registrations = (row.registrations ?? []) as Record<
      string,
      unknown
    >[];
    for (const reg of registrations) {
      const userId = (reg.user_id ?? reg.userId) as string | undefined;
      if (userId) userIds.add(userId);
    }
  }
  if (userIds.size === 0) return rows;
  const profiles = await tdb
    .select({
      id: userInfoTable.id,
      nickname: userInfoTable.nickname,
      avatarUrl: userInfoTable.avatar_url,
    })
    .from(userInfoTable)
    .where(drizzle.inArray(userInfoTable.id, [...userIds]));
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  return rows.map((row) => {
    const registrations = (row.registrations ?? []) as Record<
      string,
      unknown
    >[];
    return {
      ...row,
      registrations: registrations.map((reg) => {
        const userId = (reg.user_id ?? reg.userId) as string | undefined;
        const profile = userId ? byId.get(userId) : undefined;
        return {
          ...reg,
          nickname: profile?.nickname ?? null,
          avatarUrl: profile?.avatarUrl ?? null,
        };
      }),
    };
  });
}

function activeDateBounds(
  range: string | null | undefined,
  today: string,
): { from: string; to: string | null } {
  const shift = (days: number): string =>
    new Date(Date.parse(`${today}T00:00:00+08:00`) + days * 86400000)
      .toISOString()
      .slice(0, 10);
  if (range === "TODAY") return { from: today, to: today };
  if (range === "WEEK") return { from: today, to: shift(7) };
  if (range === "MONTH") return { from: today, to: shift(31) };
  if (range === "YEAR") return { from: today, to: shift(366) };
  return { from: today, to: null };
}

async function publishEvent(
  ctx: GQLContext,
  activeId: string,
  event: { type: string; payload: Record<string, unknown> },
): Promise<void> {
  try {
    const env = envWithPubSub(ctx);
    const pubsubId = env.PUBSUB.idFromName(`active:${activeId}`);
    const stub = env.PUBSUB.get(pubsubId);
    await stub.fetch("https://internal/publish", {
      method: "POST",
      body: JSON.stringify({
        type: event.type,
        payload: event.payload,
        timestamp: Date.now(),
      }),
    });
  } catch {
    // PubSub is best-effort; don't fail the mutation
  }
}

// ─── Type Definitions ─────────────────────────────────────────────────────

export const activesTypeDefs = `
  extend type Mutation {
    createActive(input: CreateActiveInput!): Active!
    joinActive(input: JoinActiveInput!): ActiveRegistration!
    leaveActive(activeId: ID!): Active
    updateActive(input: UpdateActiveInput!): Active!
    removeActive(id: ID!): Active!
    removeActiveRegistration(registrationId: ID!): ActiveRegistration!
    batchRemoveActives(ids: [ID!]!): [Active!]!
  }

  extend type Query {
    activeParticipants(activeId: ID!): [ActiveRegistration!]!
    managedActives(storeId: ID, filter: ActiveFilterInput): [Active!]!
    managedActive(id: ID!): Active!
  }
`;

// ─── Resolvers ────────────────────────────────────────────────────────────

export const activesResolvers = {
  Mutation: {
    async createActive(
      _source: unknown,
      args: { input: unknown },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(createActiveSchema, args.input);
      const isStaff = hasRole(ctx.role, "staff");
      const kind = input.kind;
      let format = input.format?.trim() || null;
      if (kind === "mahjong") {
        if (input.maxPlayers < 3 || input.maxPlayers > 4)
          throw validationError("maxPlayers", "日麻局需要 3 或 4 人");
        if (!format || !(MAHJONG_FORMATS as readonly string[]).includes(format))
          throw validationError("format", "请选择东风或半庄");
      } else {
        format = null;
      }
      validatePlayerDate(input.date);

      const tdb = dbFactory(ctx.env.DB);
      if (input.storeId) {
        const store = await tdb.query.storesTable.findFirst({
          where: (s, { eq }) => eq(s.id, input.storeId as string),
          columns: { id: true },
        });
        if (!store) throw validationError("storeId", "门店不存在");
      }
      if (input.boardGameId) {
        const game = await tdb.query.boardGamesTable.findFirst({
          where: (g, { eq }) => eq(g.id, input.boardGameId as string),
          columns: { id: true },
        });
        if (!game) throw validationError("boardGameId", "桌游不存在");
        if (input.storeId) {
          const stock = await gameStockAtStore(
            tdb,
            input.storeId as string,
            input.boardGameId as string,
          );
          if (stock <= 0)
            throw validationError(
              "boardGameId",
              "这家门店目前没有这款桌游的库存",
            );
        }
      }
      if (!isStaff) {
        const upcoming = await tdb.query.activesTable.findMany({
          where: (a, { eq, gte, and }) =>
            and(eq(a.creator_id, ctx.userId), gte(a.date, storeToday())),
          columns: { id: true },
        });
        if (upcoming.length >= PLAYER_ACTIVE_LIMIT)
          throw validationError(
            "active",
            `同时最多发起 ${PLAYER_ACTIVE_LIMIT} 个未开始的局`,
          );
        await assertUserContent(ctx, [input.title, input.content]);
      }

      const [inserted] = await tdb
        .insert(activesTable)
        .values({
          creator_id: ctx.userId,
          title: input.title,
          game_kind: kind,
          format,
          board_game_id: input.boardGameId ?? null,
          date: input.date,
          time: input.time ?? null,
          max_players: input.maxPlayers,
          content: input.content ?? null,
          is_game: input.isGame,
          store_id: input.storeId ?? null,
        })
        .returning();

      await tdb.insert(activeRegistrationsTable).values({
        active_id: inserted.id,
        user_id: ctx.userId,
        is_watching: false,
      });

      const active = await fetchActiveOrThrow(tdb, inserted.id);

      await publishEvent(ctx, inserted.id, {
        type: "ACTIVE_CREATED",
        payload: {
          userId: ctx.userId,
          title: input.title,
          date: input.date,
        },
      });

      return toGqlActive(active);
    },

    async joinActive(
      _source: unknown,
      args: { input: unknown },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(joinActiveSchema, args.input);

      const tdb = dbFactory(ctx.env.DB);
      const active = await tdb.query.activesTable.findFirst({
        where: (a, { eq }) => eq(a.id, input.activeId),
        with: { registrations: true },
      });

      if (!active || active.hidden_at) throw notFound("约局不存在或已下架");
      if (active.creator_id === ctx.userId) {
        throw validationError("activeId", "发起人不需要报名自己的局");
      }

      const existing = active.registrations.find(
        (r) => r.user_id === ctx.userId,
      );
      if (existing) {
        throw validationError("activeId", "你已经报过名了");
      }

      if (!input.isWatching) {
        const joinedCount = active.registrations.filter(
          (r) => !r.is_watching,
        ).length;
        if (joinedCount >= active.max_players) {
          throw validationError("activeId", "这个局已经满员");
        }
      }

      const [reg] = await tdb
        .insert(activeRegistrationsTable)
        .values({
          active_id: input.activeId,
          user_id: ctx.userId,
          is_watching: input.isWatching,
        })
        .returning();

      const userInfo = await tdb.query.userInfoTable.findFirst({
        where: (info, { eq }) => eq(info.id, ctx.userId),
        columns: { nickname: true, uid: true },
      });

      await publishEvent(ctx, input.activeId, {
        type: "PARTICIPANT_JOINED",
        payload: {
          userId: ctx.userId,
          nickname: userInfo?.nickname ?? "Anonymous",
        },
      });

      await notifyUser(tdb, active.creator_id, {
        type: "ACTIVE_JOIN",
        title: "有人报名了你的局",
        body: `${userInfo?.nickname ?? "一位玩家"}${input.isWatching ? "（围观）" : ""}加入了「${active.title}」`,
        link: `/pages/active/index?id=${input.activeId}`,
      }).catch(() => {});

      return toGqlRegistration({
        ...reg,
        nickname: userInfo?.nickname ?? "Anonymous",
        uid: userInfo?.uid ?? null,
      });
    },

    async leaveActive(
      _source: unknown,
      args: { activeId: string },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(leaveActiveSchema, args);

      const tdb = dbFactory(ctx.env.DB);
      const active = await tdb.query.activesTable.findFirst({
        where: (a, { eq }) => eq(a.id, input.activeId),
        columns: {
          id: true,
          creator_id: true,
          title: true,
          is_system_recommended: true,
        },
        with: {
          registrations: {
            columns: {
              id: true,
              user_id: true,
              is_watching: true,
            },
          },
        },
      });

      if (!active) throw notFound("约局不存在或已下架");
      if (active.is_system_recommended) {
        throw validationError("activeId", "官方推荐局不能退出");
      }

      if (active.creator_id === ctx.userId) {
        // Creator deletes: never silently drop other players' seats.
        if (!hasRole(ctx.role, "staff")) {
          const others = active.registrations.filter(
            (reg) => !reg.is_watching && reg.user_id !== ctx.userId,
          );
          if (others.length > 0)
            throw validationError(
              "activeId",
              `已有 ${others.length} 人报名，请联系门店取消`,
            );
        }
        // Creator deletes: remove all registrations + active
        const others = active.registrations.filter(
          (reg) => reg.user_id !== ctx.userId,
        );
        await tdb
          .delete(activeRegistrationsTable)
          .where(
            drizzle.eq(activeRegistrationsTable.active_id, input.activeId),
          );
        await tdb
          .delete(activesTable)
          .where(drizzle.eq(activesTable.id, input.activeId));

        await publishEvent(ctx, input.activeId, {
          type: "ACTIVE_DELETED",
          payload: { userId: ctx.userId },
        });

        await Promise.all(
          others.map((reg) =>
            notifyUser(tdb, reg.user_id, {
              type: "ACTIVE_CANCELLED",
              title: "约局已取消",
              body: `${active.title} 已取消`,
              link: "",
            }).catch(() => {}),
          ),
        );

        return null;
      }

      // Participant leaves: remove only their registration
      await tdb
        .delete(activeRegistrationsTable)
        .where(
          drizzle.and(
            drizzle.eq(activeRegistrationsTable.active_id, input.activeId),
            drizzle.eq(activeRegistrationsTable.user_id, ctx.userId),
          ),
        );

      await publishEvent(ctx, input.activeId, {
        type: "PARTICIPANT_LEFT",
        payload: { userId: ctx.userId },
      });

      await notifyUser(tdb, active.creator_id, {
        type: "ACTIVE_LEAVE",
        title: "有人取消了报名",
        body: `有人退出了「${active.title}」`,
        link: `/pages/active/index?id=${input.activeId}`,
      }).catch(() => {});

      const updated = await fetchActiveOrThrow(tdb, input.activeId);
      return toGqlActive(updated);
    },

    async updateActive(
      _source: unknown,
      args: { input: unknown },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(updateActiveSchema, args.input);

      const tdb = dbFactory(ctx.env.DB);
      const active = await fetchActiveOrThrow(tdb, input.id);
      // 后台可以改任意局；玩家只能改自己发起的局。
      requireOwner(ctx, active, "creator_id");
      const isStaff = hasRole(ctx.role, "staff");
      const kind = (active.game_kind as string | undefined) ?? "board";
      const { id, ...fields } = input;

      if (fields.date !== undefined) validatePlayerDate(fields.date);
      if (fields.maxPlayers !== undefined) {
        const taken = (
          (active.registrations ?? []) as Record<string, unknown>[]
        ).filter((reg) => !reg.is_watching).length;
        if (fields.maxPlayers < taken)
          throw validationError(
            "maxPlayers",
            `已有 ${taken} 人报名，名额不能少于已报名人数`,
          );
        if (kind === "mahjong") {
          if (fields.maxPlayers < 3 || fields.maxPlayers > 4)
            throw validationError("maxPlayers", "日麻局需要 3 或 4 人");
        } else if (fields.maxPlayers < 2 || fields.maxPlayers > 50) {
          throw validationError("maxPlayers", "桌游局需要 2 到 50 人");
        }
      }
      if (fields.format !== undefined && fields.format !== null) {
        if (kind !== "mahjong")
          throw validationError("format", "只有日麻局可以设置东风/半庄");
        if (!(MAHJONG_FORMATS as readonly string[]).includes(fields.format))
          throw validationError("format", "请选择东风或半庄");
      }
      if (fields.boardGameId) {
        const game = await tdb.query.boardGamesTable.findFirst({
          where: (g, { eq }) => eq(g.id, fields.boardGameId as string),
          columns: { id: true },
        });
        if (!game) throw validationError("boardGameId", "桌游不存在");
      }
      if (
        !isStaff &&
        (fields.title !== undefined || fields.content !== undefined)
      )
        await assertUserContent(ctx, [
          fields.title ?? (active.title as string),
          fields.content ?? (active.content as string | null),
        ]);

      const updateData: Record<string, unknown> = {
        update_at: new Date(),
      };
      if (fields.title !== undefined) updateData.title = fields.title;
      if (fields.format !== undefined)
        updateData.format = fields.format || null;
      if (fields.boardGameId !== undefined)
        updateData.board_game_id = fields.boardGameId;
      if (fields.date !== undefined) updateData.date = fields.date;
      if (fields.time !== undefined) updateData.time = fields.time;
      if (fields.maxPlayers !== undefined)
        updateData.max_players = fields.maxPlayers;
      if (fields.content !== undefined) updateData.content = fields.content;
      if (fields.isGame !== undefined) updateData.is_game = fields.isGame;

      if (Object.keys(updateData).length <= 1) {
        throw validationError("input", "No fields to update");
      }

      await tdb
        .update(activesTable)
        .set(updateData)
        .where(drizzle.eq(activesTable.id, id));

      const updated = await fetchActiveOrThrow(tdb, id);
      return toGqlActive(updated);
    },

    async hideActive(
      _source: unknown,
      args: { id: string; reason?: string | null },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      requireStaff(ctx);
      const input = zodToGraphQLError(
        z.object({
          id: z.string().min(1),
          reason: z.string().trim().max(200).nullable().optional(),
        }),
        args,
      );
      const tdb = dbFactory(ctx.env.DB);
      const [updated] = await tdb
        .update(activesTable)
        .set({
          hidden_at: new Date(),
          hidden_reason: input.reason?.trim() || null,
          update_at: new Date(),
        })
        .where(drizzle.eq(activesTable.id, input.id))
        .returning();
      if (!updated) throw notFound("约局不存在或已下架");
      const fresh = await fetchActiveOrThrow(tdb, input.id);
      const reason = input.reason?.trim();
      const targets = new Set<string>([fresh.creator_id as string]);
      for (const reg of (fresh.registrations ?? []) as Record<
        string,
        unknown
      >[]) {
        if (typeof reg.user_id === "string") targets.add(reg.user_id);
      }
      await Promise.all(
        [...targets].map((userId) =>
          notifyUser(tdb, userId, {
            type: "ACTIVE_HIDDEN",
            title: "约局被门店下架",
            body: `「${fresh.title}」已被门店下架${reason ? `：${reason}` : ""}`,
            link: "",
          }).catch(() => {}),
        ),
      );
      return toGqlActive(fresh);
    },
    async restoreActive(
      _source: unknown,
      args: { id: string },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      requireStaff(ctx);
      const input = zodToGraphQLError(
        z.object({ id: z.string().min(1) }),
        args,
      );
      const tdb = dbFactory(ctx.env.DB);
      const [updated] = await tdb
        .update(activesTable)
        .set({ hidden_at: null, hidden_reason: null, update_at: new Date() })
        .where(drizzle.eq(activesTable.id, input.id))
        .returning();
      if (!updated) throw notFound("约局不存在或已下架");
      const fresh = await fetchActiveOrThrow(tdb, input.id);
      await notifyUser(tdb, fresh.creator_id as string, {
        type: "ACTIVE_RESTORED",
        title: "约局已恢复上架",
        body: `「${fresh.title}」已重新上架`,
        link: `/pages/active/index?id=${input.id}`,
      }).catch(() => {});
      return toGqlActive(fresh);
    },
    async removeActive(
      _source: unknown,
      args: { id: string },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(removeActiveSchema, args);

      const tdb = dbFactory(ctx.env.DB);
      const active = await fetchActiveOrThrow(tdb, input.id);
      requireOwner(ctx, active, "creator_id");
      const isStaff = hasRole(ctx.role, "staff");
      // 玩家取消时不能静默清空别人的报名；已有其他玩家时交给门店处理。
      if (!isStaff) {
        const others = (
          (active.registrations ?? []) as Record<string, unknown>[]
        ).filter((reg) => !reg.is_watching && reg.user_id !== ctx.userId);
        if (others.length > 0)
          throw validationError(
            "id",
            `已有 ${others.length} 人报名，请联系门店取消`,
          );
      }

      const registrations = (active.registrations ?? []) as Record<
        string,
        unknown
      >[];
      await tdb
        .delete(activeRegistrationsTable)
        .where(drizzle.eq(activeRegistrationsTable.active_id, input.id));
      await tdb
        .delete(activesTable)
        .where(drizzle.eq(activesTable.id, input.id));

      await Promise.all(
        registrations
          .filter(
            (reg) =>
              typeof reg.user_id === "string" && reg.user_id !== ctx.userId,
          )
          .map((reg) =>
            notifyUser(tdb, reg.user_id as string, {
              type: "ACTIVE_CANCELLED",
              title: "约局已取消",
              body: `「${active.title}」已被取消`,
              link: "",
            }).catch(() => {}),
          ),
      );

      return toGqlActive(active);
    },

    async removeActiveRegistration(
      _source: unknown,
      args: { registrationId: string },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const input = zodToGraphQLError(removeRegistrationSchema, args);

      const tdb = dbFactory(ctx.env.DB);
      const registration = await tdb.query.activeRegistrationsTable.findFirst({
        where: (r, { eq }) => eq(r.id, input.registrationId),
        columns: {
          id: true,
          active_id: true,
          user_id: true,
          is_watching: true,
          create_at: true,
        },
      });

      if (!registration) throw notFound("报名记录不存在");

      await tdb
        .delete(activeRegistrationsTable)
        .where(drizzle.eq(activeRegistrationsTable.id, input.registrationId));

      return toGqlRegistration(registration as Record<string, unknown>);
    },

    async batchRemoveActives(
      _source: unknown,
      args: { ids: string[] },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const input = zodToGraphQLError(batchRemoveSchema, args);

      const tdb = dbFactory(ctx.env.DB);

      const rows = await tdb.query.activesTable.findMany({
        where: (a, { inArray }) => inArray(a.id, input.ids),
        with: {
          boardGame: true,
          creator: {
            columns: { id: true, name: true, image: true, role: true },
            with: {
              userInfo: { columns: { nickname: true, avatar_url: true } },
            },
          },
          registrations: {
            columns: {
              id: true,
              active_id: true,
              user_id: true,
              is_watching: true,
              create_at: true,
            },
          },
        },
      });

      await tdb
        .delete(activeRegistrationsTable)
        .where(drizzle.inArray(activeRegistrationsTable.active_id, input.ids));
      await tdb
        .delete(activesTable)
        .where(drizzle.inArray(activesTable.id, input.ids));

      return rows.map((r) => toGqlActive(r as Record<string, unknown>));
    },
  },
  Query: {
    // 玩家端约局列表：未过期的局，按日期/时间排序。
    async actives(
      _source: unknown,
      args: { input?: unknown },
      ctx: GQLContext,
    ) {
      const input = zodToGraphQLError(activeListSchema, args.input ?? {});
      const tdb = dbFactory(ctx.env.DB);
      const today = new Date(Date.now() + 8 * 3600000)
        .toISOString()
        .slice(0, 10);
      const bounds = activeDateBounds(input.dateRange, today);
      const limit = Math.min(input.pagination?.limit ?? 20, 50);
      const rows = await tdb.query.activesTable.findMany({
        where: (a, { gte, lte, eq, and, isNull }) => {
          const conditions: ReturnType<typeof eq>[] = [];
          conditions.push(isNull(a.hidden_at));
          if (!input.showExpired) conditions.push(gte(a.date, bounds.from));
          if (bounds.to) conditions.push(lte(a.date, bounds.to));
          if (input.storeId) conditions.push(eq(a.store_id, input.storeId));
          if (input.kind) conditions.push(eq(a.game_kind, input.kind));
          return conditions.length > 0 ? and(...conditions) : undefined;
        },
        orderBy: (a, { asc }) => [asc(a.date), asc(a.time)],
        limit,
        with: {
          boardGame: true,
          creator: {
            columns: { id: true, name: true, image: true, role: true },
            with: {
              userInfo: { columns: { nickname: true, avatar_url: true } },
            },
          },
          registrations: {
            columns: {
              id: true,
              active_id: true,
              user_id: true,
              is_watching: true,
              create_at: true,
            },
          },
        },
      });
      const items = await withRegistrantProfiles(
        tdb,
        rows as Record<string, unknown>[],
      );
      return {
        items: items.map((row) => toGqlActive(row)),
        pageInfo: {
          offset: 0,
          limit,
          total: items.length,
          nextCursor: null,
          hasMore: rows.length === limit,
        },
      };
    },
    // 玩家端约局详情；公开可读，报名仍需要登录。
    async active(_source: unknown, args: { id: string }, ctx: GQLContext) {
      const input = zodToGraphQLError(
        z.object({ id: z.string().min(1) }),
        args,
      );
      const tdb = dbFactory(ctx.env.DB);
      const row = await fetchActiveOrThrow(tdb, input.id);
      if (row.hidden_at) throw notFound("约局不存在或已下架");
      const [enriched] = await withRegistrantProfiles(tdb, [row]);
      return toGqlActive(enriched);
    },
    // 我发起的局：创建者自己的列表，含已过期的局，按日期升序。
    async myActives(_source: unknown, _args: unknown, ctx: GQLContext) {
      requireAuth(ctx);
      const tdb = dbFactory(ctx.env.DB);
      const rows = await tdb.query.activesTable.findMany({
        where: (a, { eq, and, isNull }) =>
          and(eq(a.creator_id, ctx.userId), isNull(a.hidden_at)),
        orderBy: (a, { asc }) => [asc(a.date), asc(a.time)],
        limit: 50,
        with: {
          boardGame: true,
          creator: {
            columns: { id: true, name: true, image: true, role: true },
            with: {
              userInfo: { columns: { nickname: true, avatar_url: true } },
            },
          },
          registrations: {
            columns: {
              id: true,
              active_id: true,
              user_id: true,
              is_watching: true,
              create_at: true,
            },
          },
        },
      });
      const items = await withRegistrantProfiles(
        tdb,
        rows as Record<string, unknown>[],
      );
      return items.map((row) => toGqlActive(row));
    },
    async activeParticipants(
      _source: unknown,
      args: { activeId: string },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(activeParticipantsSchema, args);

      const tdb = dbFactory(ctx.env.DB);
      const registrations = await tdb.query.activeRegistrationsTable.findMany({
        where: (r, { eq }) => eq(r.active_id, input.activeId),
      });

      const participants = await Promise.all(
        registrations.map(async (reg) => {
          const userInfo = await tdb.query.userInfoTable.findFirst({
            where: (info, { eq }) => eq(info.id, reg.user_id),
            columns: { nickname: true, uid: true },
          });
          return toGqlRegistration({
            ...reg,
            nickname: userInfo?.nickname ?? "Anonymous",
            uid: userInfo?.uid ?? null,
          });
        }),
      );

      return participants;
    },

    async managedActives(
      _source: unknown,
      args: {
        storeId?: string | null;
        filter?: {
          search?: string | null;
          status?: (string | null)[] | null;
          store?: string | null;
          type?: string | null;
          creator?: string | null;
          kind?: string | null;
          source?: string | null;
          sortBy?: string | null;
          sortOrder?: "ASC" | "DESC" | null;
          pagination?: { cursor?: string | null; limit?: number | null } | null;
        } | null;
      },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const tdb = dbFactory(ctx.env.DB);

      // ── No filter: legacy behavior ──────────────────────────────────
      if (!args.filter) {
        const storeId = args.storeId;
        const rows = await tdb.query.activesTable.findMany({
          where: storeId ? (a, { eq }) => eq(a.store_id, storeId) : undefined,
          orderBy: (a, { desc }) => desc(a.create_at),
          with: {
            boardGame: true,
            creator: {
              columns: { id: true, name: true, image: true, role: true },
              with: {
                userInfo: { columns: { nickname: true, avatar_url: true } },
              },
            },
            registrations: {
              columns: {
                id: true,
                active_id: true,
                user_id: true,
                is_watching: true,
                create_at: true,
              },
            },
          },
        });

        return rows.map((r) => toGqlActive(r as Record<string, unknown>));
      }

      // ── DB-level filtering (relational query API with dynamic where) ──
      const { filter } = args;
      const pagination = filter.pagination ?? { limit: 20 };
      const limit = pagination.limit ?? 20;
      const cursor = pagination.cursor ?? null;

      const todayStr = new Date().toISOString().slice(0, 10);

      // Normalize status filter — actives table has no status column;
      // active = date >= today, expired = date < today
      const statuses = (filter.status ?? []).filter(
        (s): s is string => s != null,
      );
      const hasActive = statuses.includes("active");
      const hasExpired = statuses.includes("expired");

      const officialIds =
        filter.source === "official" || filter.source === "player"
          ? (
              await tdb.query.users.findMany({
                where: (u, { inArray }) =>
                  inArray(u.role, ["staff", "admin"] as const),
                columns: { id: true },
              })
            ).map((u) => u.id)
          : [];

      const rows = await tdb.query.activesTable.findMany({
        where: (a, { eq, like, gte, lt, gt, and, inArray, notInArray }) => {
          const conds: ReturnType<typeof eq>[] = [];
          if (filter.kind)
            conds.push(eq(a.game_kind, filter.kind as "board" | "mahjong"));
          if (filter.source === "official") {
            conds.push(
              officialIds.length > 0
                ? inArray(a.creator_id, officialIds)
                : eq(a.creator_id, "__none__"),
            );
          }
          if (filter.source === "player" && officialIds.length > 0) {
            conds.push(notInArray(a.creator_id, officialIds));
          }

          if (filter.search) {
            conds.push(like(a.title, `%${filter.search}%`));
          }

          // Status: only apply if exactly one status value is selected
          // (both = no filter, neither = no filter)
          if (hasActive && !hasExpired) conds.push(gte(a.date, todayStr));
          if (hasExpired && !hasActive) conds.push(lt(a.date, todayStr));

          if (filter.type) {
            conds.push(eq(a.is_game, filter.type === "game"));
          }
          if (filter.creator) {
            conds.push(eq(a.creator_id, filter.creator));
          }

          const storeId = filter.store || args.storeId;
          if (storeId) {
            conds.push(eq(a.store_id, storeId));
          }

          if (cursor) {
            conds.push(gt(a.id, cursor));
          }

          return conds.length > 0 ? and(...conds) : undefined;
        },
        orderBy: (a, { desc, asc }) => {
          const orderFn = filter.sortOrder === "ASC" ? asc : desc;
          switch (filter.sortBy) {
            case "title":
              return [orderFn(a.title)];
            case "date":
              return [orderFn(a.date)];
            case "max_players":
              return [orderFn(a.max_players)];
            case "update_at":
              return [orderFn(a.update_at)];
            case "id":
              return [orderFn(a.id)];
            default:
              return [orderFn(a.create_at)];
          }
        },
        limit,
        with: {
          boardGame: true,
          creator: {
            columns: { id: true, name: true, image: true, role: true },
            with: {
              userInfo: { columns: { nickname: true, avatar_url: true } },
            },
          },
          registrations: {
            columns: {
              id: true,
              active_id: true,
              user_id: true,
              is_watching: true,
              create_at: true,
            },
          },
        },
      });

      return rows.map((r) => toGqlActive(r as Record<string, unknown>));
    },

    async managedActive(
      _source: unknown,
      args: { id: string },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const tdb = dbFactory(ctx.env.DB);
      const active = await fetchActiveOrThrow(tdb, args.id);
      return toGqlActive(active);
    },
  },
};
