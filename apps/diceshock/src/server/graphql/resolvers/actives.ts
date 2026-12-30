import dbFactory, {
  activeRegistrationsTable,
  activesTable,
  drizzle,
  userInfoTable,
} from "@lib/db";
import { z } from "zod/v4";
import { hasRole } from "@/server/apis/wechat/graphql/permissions";
import { assertPublicText, UGC_LIMITS } from "@/server/services/ugc";
import { boardGameCoverUrl } from "@/server/utils/boardGameCover";
import { cfImageUrl } from "@/shared/utils/cfImage";
import type { GQLContext } from "../context";
import { forbidden, notFound, validationError } from "../errors";
import { requireAuth, requireOwner, requireStaff } from "../guards";
import { zodToGraphQLError } from "../validate";
import { gameStockAtStore, storeInventoryMode } from "./inventory";
import { notifyUserSafe } from "./notifications";

const PLAYER_ACTIVE_LIMIT = 3;
const ACTIVE_MAX_DAYS_AHEAD = 90;
const MAHJONG_FORMATS = ["东风", "半庄"] as const;
const STORE_TZ_OFFSET_MS = 8 * 3600000;

/** Calendar date in the store timezone (UTC+8). */
function storeToday(): string {
  return new Date(Date.now() + STORE_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

/** Wall-clock time (HH:mm) in the store timezone (UTC+8). */
function storeNowTime(): string {
  return new Date(Date.now() + STORE_TZ_OFFSET_MS).toISOString().slice(11, 16);
}

/**
 * Whether a session has already started in store-local time. Sessions without
 * a time stay open for the whole calendar day and close at the next day; the
 * same rule is enforced by joinActive's conditional insert (P1-02).
 */
function isScheduleStarted(
  date: string,
  time: string | null,
  today: string,
  now: string,
): boolean {
  if (date < today) return true;
  if (date > today) return false;
  return time !== null && time <= now;
}

type SqlValue = string | number | null;

/**
 * Build the statement pair that cancels actives and notifies every
 * registration present at delete time (P1-03). Both statements share `where`,
 * so notifications are only generated for the rows that are actually deleted,
 * and registrations created between the caller's pre-read and this batch are
 * still notified.
 */
function cancelActiveBatch(
  db: D1Database,
  options: {
    where: string;
    params: SqlValue[];
    title: string;
    /** SQL expression returning the notification body, e.g. `'「' || actives.title || '」'`. */
    bodyExpr: string;
    link: string;
    /** The operator is excluded from notifications; everyone else gets one. */
    excludeUserId: string | null;
    now: number;
  },
): D1PreparedStatement[] {
  const exclude = options.excludeUserId ? " AND r.user_id <> ?" : "";
  const notifyBinds: SqlValue[] = [
    "ACTIVE_CANCELLED",
    options.title,
    options.link,
    options.now,
    ...options.params,
  ];
  if (options.excludeUserId) notifyBinds.push(options.excludeUserId);
  return [
    db
      .prepare(
        `INSERT INTO user_notifications
           (id, user_id, type, title, body, link, read_at, create_at)
         SELECT lower(hex(randomblob(16))), r.user_id, ?, ?, ${options.bodyExpr}, ?, NULL, ?
         FROM actives
         JOIN active_registrations r ON r.active_id = actives.id
         WHERE ${options.where}${exclude}`,
      )
      .bind(...notifyBinds),
    db
      .prepare(`DELETE FROM actives WHERE ${options.where}`)
      .bind(...options.params),
  ];
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day) + days * 86400000)
    .toISOString()
    .slice(0, 10);
}

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function isValidTime(time: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
}

function isPastMoment(date: string, time: string): boolean {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  return Date.UTC(year, month - 1, day, hour - 8, minute) <= Date.now();
}

function validateSchedule(date: string, time: string | null): void {
  if (!isValidDate(date)) throw validationError("date", "日期无效");
  const today = storeToday();
  if (date < today) throw validationError("date", "不能发起过去的局");
  if (date > addDays(today, ACTIVE_MAX_DAYS_AHEAD))
    throw validationError("date", `最多提前 ${ACTIVE_MAX_DAYS_AHEAD} 天发起`);
  if (time) {
    if (!isValidTime(time)) throw validationError("time", "时间无效");
    if (date === today && isPastMoment(date, time))
      throw validationError("time", "这个时间已经过了");
  }
}

// ─── Zod Schemas ──────────────────────────────────────────────────────────

const createActiveSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "请填写标题")
    .max(UGC_LIMITS.title, "标题过长"),
  kind: z.enum(["board", "mahjong"]).default("board"),
  format: z.string().trim().max(10).nullish(),
  boardGameId: z.string().trim().min(1, "桌游不能为空").nullable().optional(),
  date: z.string().min(1, "请选择日期"),
  time: z.string().nullable().optional(),
  maxPlayers: z.number().int().min(2).max(100),
  content: z
    .string()
    .trim()
    .max(UGC_LIMITS.content, "说明最多 2000 字")
    .nullable()
    .optional(),
  isGame: z.boolean().default(true),
  storeId: z.string().trim().min(1, "门店不能为空").nullable().optional(),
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
  title: z.string().trim().min(1).max(UGC_LIMITS.title).optional(),
  format: z.string().trim().max(10).nullish(),
  boardGameId: z.string().trim().min(1, "桌游不能为空").nullable().optional(),
  date: z.string().optional(),
  time: z.string().nullable().optional(),
  maxPlayers: z.number().int().min(2).max(100).optional(),
  content: z
    .string()
    .trim()
    .max(UGC_LIMITS.content, "说明最多 2000 字")
    .nullable()
    .optional(),
  isGame: z.boolean().optional(),
});

const removeActiveSchema = z.object({
  id: z.string().min(1),
});

const removeRegistrationSchema = z.object({
  registrationId: z.string().min(1),
});

const batchRemoveSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(100),
});

const activeParticipantsSchema = z.object({
  activeId: z.string().min(1),
});

const activeListSchema = z.object({
  storeId: z.string().nullish(),
  showExpired: z.boolean().optional(),
  dateRange: z.enum(["TODAY", "WEEK", "MONTH", "YEAR"]).nullish(),
  dateFrom: z.string().nullish(),
  dateTo: z.string().nullish(),
  kind: z.enum(["board", "mahjong"]).nullish(),
  pagination: z
    .object({
      cursor: z.string().nullish(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).optional(),
    })
    .nullish(),
});

type ActiveState = {
  kind: "board" | "mahjong";
  title: string;
  content: string | null;
  format: string | null;
  date: string;
  time: string | null;
  maxPlayers: number;
  boardGameId: string | null;
  storeId: string | null;
  isGame: boolean;
};

/**
 * Live write-time predicate shared by create/update and notification fan-out.
 * Re-checks the store, board game and managed-store stock at the moment of the
 * write so changes after validateActiveState cannot slip through.
 */
function activeWriteValiditySql(state: {
  storeId: string | null;
  boardGameId: string | null;
}): { sql: string; params: SqlValue[] } {
  let sql = "";
  const params: SqlValue[] = [];
  if (state.storeId) {
    sql += " AND EXISTS (SELECT 1 FROM stores WHERE id = ? AND is_active = 1)";
    params.push(state.storeId);
  }
  if (state.boardGameId) {
    sql +=
      " AND EXISTS (SELECT 1 FROM board_games_table WHERE id = ? AND removeDate = 0)";
    params.push(state.boardGameId);
    if (state.storeId) {
      sql += ` AND (
        NOT EXISTS (SELECT 1 FROM stores WHERE id = ? AND inventory_mode = 'managed')
        OR EXISTS (
          SELECT 1 FROM store_inventory
           WHERE store_id = ? AND board_game_id = ?
             AND status = 'available' AND quantity > 0
        )
      )`;
      params.push(state.storeId, state.storeId, state.boardGameId);
    }
  }
  return { sql, params };
}

/**
 * Update-time validity predicate. When the request does not change the board
 * game, validate the live actives.board_game_id instead of a stale snapshot so
 * a concurrent game change (or stock change on that new game) cannot slip by.
 */
function activeUpdateValiditySql(
  changingBoardGameId: boolean,
  boardGameId: string | null,
): { sql: string; params: SqlValue[] } {
  let sql = ` AND (
    actives.store_id IS NULL
    OR EXISTS (SELECT 1 FROM stores WHERE id = actives.store_id AND is_active = 1)
  )`;
  const params: SqlValue[] = [];
  if (changingBoardGameId) {
    if (boardGameId === null) return { sql, params };
    sql +=
      " AND EXISTS (SELECT 1 FROM board_games_table bg WHERE bg.id = ? AND bg.removeDate = 0)";
    params.push(boardGameId);
    sql += ` AND (
      actives.store_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM stores st
         WHERE st.id = actives.store_id AND st.inventory_mode = 'managed'
      )
      OR EXISTS (
        SELECT 1 FROM store_inventory si
         WHERE si.store_id = actives.store_id
           AND si.board_game_id = ?
           AND si.status = 'available' AND si.quantity > 0
      )
    )`;
    params.push(boardGameId);
    return { sql, params };
  }
  sql += ` AND (
    actives.board_game_id IS NULL
    OR EXISTS (
      SELECT 1 FROM board_games_table bg
       WHERE bg.id = actives.board_game_id AND bg.removeDate = 0
    )
  )`;
  sql += ` AND (
    actives.store_id IS NULL
    OR actives.board_game_id IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM stores st
       WHERE st.id = actives.store_id AND st.inventory_mode = 'managed'
    )
    OR EXISTS (
      SELECT 1 FROM store_inventory si
       WHERE si.store_id = actives.store_id
         AND si.board_game_id = actives.board_game_id
         AND si.status = 'available' AND si.quantity > 0
    )
  )`;
  return { sql, params };
}

async function throwActiveWriteFailure(
  tdb: ReturnType<typeof dbFactory>,
  state: ActiveState,
): Promise<never> {
  if (state.storeId) {
    const store = await tdb.query.storesTable.findFirst({
      where: (s, { eq }) => eq(s.id, state.storeId as string),
      columns: { id: true, is_active: true },
    });
    if (!store) throw validationError("storeId", "门店不存在");
    if (store.is_active !== 1)
      throw validationError("storeId", "门店暂停营业，暂不能发起约局");
  }
  if (state.boardGameId) {
    const game = await tdb.query.boardGamesTable.findFirst({
      where: (g, { eq }) => eq(g.id, state.boardGameId as string),
      columns: { id: true, removeDate: true },
    });
    if (!game) throw validationError("boardGameId", "桌游不存在");
    if (game.removeDate?.getTime() !== 0)
      throw validationError("boardGameId", "这款桌游已下架，不能发起约局");
    if (state.storeId) {
      const mode = await storeInventoryMode(tdb, state.storeId);
      if (mode === "managed") {
        const stock = await gameStockAtStore(
          tdb,
          state.storeId,
          state.boardGameId,
        );
        if (stock <= 0)
          throw validationError(
            "boardGameId",
            "这家门店目前没有这款桌游的库存",
          );
      }
    }
  }
  throw validationError(
    "active",
    `同时最多发起 ${PLAYER_ACTIVE_LIMIT} 个未开始的局`,
  );
}

/**
 * Shared domain validation for create and update. Concurrency-sensitive checks
 * (capacity, rate limit) are also enforced by conditional SQL below; this
 * function keeps the business rules identical between both mutations.
 */
async function validateActiveState(
  tdb: ReturnType<typeof dbFactory>,
  state: ActiveState,
  options: { joinedCount?: number; checkSchedule: boolean },
): Promise<void> {
  if (!state.title.trim()) throw validationError("title", "请填写标题");
  if (state.content && state.content.length > UGC_LIMITS.content)
    throw validationError("content", "说明最多 2000 字");
  if (options.checkSchedule) validateSchedule(state.date, state.time);

  if (state.kind === "mahjong") {
    if (state.maxPlayers < 3 || state.maxPlayers > 4)
      throw validationError("maxPlayers", "日麻局需要 3 或 4 人");
    if (
      !state.format ||
      !(MAHJONG_FORMATS as readonly string[]).includes(state.format)
    )
      throw validationError("format", "请选择东风或半庄");
  } else {
    if (state.format)
      throw validationError("format", "只有日麻局可以设置东风/半庄");
    if (state.maxPlayers < 2 || state.maxPlayers > 50)
      throw validationError("maxPlayers", "桌游局需要 2 到 50 人");
  }

  if (
    options.joinedCount !== undefined &&
    state.maxPlayers < options.joinedCount
  )
    throw validationError(
      "maxPlayers",
      `已有 ${options.joinedCount} 人报名，名额不能少于已报名人数`,
    );

  if (state.storeId) {
    const store = await tdb.query.storesTable.findFirst({
      where: (s, { eq }) => eq(s.id, state.storeId as string),
      columns: { id: true, is_active: true },
    });
    if (!store) throw validationError("storeId", "门店不存在");
    if (store.is_active !== 1)
      throw validationError("storeId", "门店暂停营业，暂不能发起约局");
  }

  if (state.boardGameId) {
    const game = await tdb.query.boardGamesTable.findFirst({
      where: (g, { eq }) => eq(g.id, state.boardGameId as string),
      columns: { id: true, removeDate: true },
    });
    if (!game) throw validationError("boardGameId", "桌游不存在");
    // The shared library only lists games whose removeDate is the epoch; a
    // removed game must not come back through a stale cache or a direct
    // GraphQL create/update either.
    if (game.removeDate?.getTime() !== 0)
      throw validationError("boardGameId", "这款桌游已下架，不能发起约局");
    if (
      state.storeId &&
      (await storeInventoryMode(tdb, state.storeId)) === "managed"
    ) {
      const stock = await gameStockAtStore(
        tdb,
        state.storeId,
        state.boardGameId,
      );
      if (stock <= 0)
        throw validationError("boardGameId", "这家门店目前没有这款桌游的库存");
    }
  }
}
// ─── Field Mappers ────────────────────────────────────────────────────────

function toGqlRegistration(
  reg: Record<string, unknown>,
): Record<string, unknown> {
  const user = reg.user as Record<string, unknown> | undefined;
  const info = user?.userInfo as Record<string, unknown> | undefined;
  const avatar =
    (info?.avatar_url as string | undefined) ??
    (reg.avatarUrl as string | undefined) ??
    (reg.avatar_url as string | undefined) ??
    null;
  return {
    id: reg.id,
    activeId: reg.active_id ?? reg.activeId,
    userId: reg.user_id ?? reg.userId,
    isWatching: Boolean(reg.is_watching ?? reg.isWatching ?? false),
    nickname:
      (info?.nickname as string | undefined) ??
      (reg.nickname as string | undefined) ??
      null,
    avatarUrl: avatar ? cfImageUrl(avatar) : null,
    uid: (reg.uid as string | undefined) ?? null,
    createdAt: reg.create_at
      ? new Date(reg.create_at as number).toISOString()
      : null,
  };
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
    coverUrl: boardGameCoverUrl(row.content, row.gstone_id ?? row.gstoneId),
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
  const nickname =
    (typeof creatorInfo?.nickname === "string" && creatorInfo.nickname) || null;
  const avatarUrl =
    (typeof creatorInfo?.avatar_url === "string" && creatorInfo.avatar_url) ||
    (typeof creatorRow?.image === "string" && creatorRow.image) ||
    null;
  // Backward-compatible creator: old clients query name/role/uid, so keep the
  // type but fill only display-safe values (no account name or real role).
  const creator = creatorRow
    ? {
        id: creatorRow.id,
        uid: null,
        name: nickname,
        email: null,
        image: avatarUrl,
        avatarUrl,
        role: "CUSTOMER",
        disabled: false,
        nickname,
        phone: null,
        points: null,
        preferredLocale: null,
        preferredStoreId: null,
        preferredTheme: null,
        meta: null,
        createdAt: null,
        membershipPlans: [],
      }
    : null;
  const publicCreator = creatorRow
    ? { id: creatorRow.id, nickname: nickname ?? "玩家", avatarUrl }
    : null;
  const isOfficial =
    creatorRow?.role === "staff" || creatorRow?.role === "admin";
  return {
    id: row.id,
    creatorId: row.creator_id ?? row.creatorId,
    creator,
    publicCreator,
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
      boardGame: { columns: { content: false } },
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
        with: {
          user: {
            columns: { id: true },
            with: {
              userInfo: { columns: { nickname: true, avatar_url: true } },
            },
          },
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
 * Inclusive calendar-date bounds (store timezone) for the quick date ranges.
 * `to` is a plain calendar date (not a UTC instant), matching the `date`
 * column so no timezone shift can drop a day (P2-09).
 */
function activeDateBounds(
  range: string | null | undefined,
  today: string,
): { from: string; to: string | null } {
  if (range === "TODAY") return { from: today, to: today };
  if (range === "WEEK") return { from: today, to: addDays(today, 7) };
  if (range === "MONTH") return { from: today, to: addDays(today, 31) };
  if (range === "YEAR") return { from: today, to: addDays(today, 366) };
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
      const format = kind === "mahjong" ? (input.format?.trim() ?? null) : null;
      const state: ActiveState = {
        kind,
        title: input.title,
        content: input.content?.trim() || null,
        format,
        date: input.date,
        time: input.time || null,
        maxPlayers: input.maxPlayers,
        boardGameId: input.boardGameId ?? null,
        storeId: input.storeId ?? null,
        isGame: input.isGame,
      };
      const tdb = dbFactory(ctx.env.DB);
      await validateActiveState(tdb, state, { checkSchedule: true });
      if (!isStaff) await assertPublicText(ctx, [state.title, state.content]);

      const activeId = crypto.randomUUID();
      const registrationId = crypto.randomUUID();
      const now = Date.now();
      const validity = activeWriteValiditySql(state);
      const results = await ctx.env.DB.batch([
        ctx.env.DB.prepare(
          `INSERT INTO actives
             (id, creator_id, title, board_game_id, store_id, game_kind, format,
              date, time, max_players, content, is_game, is_system_recommended,
              create_at, update_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?
           WHERE (? = 1 OR
             (SELECT COUNT(*) FROM actives
              WHERE creator_id = ? AND date >= ? AND hidden_at IS NULL) < ${PLAYER_ACTIVE_LIMIT})
             ${validity.sql}`,
        ).bind(
          activeId,
          ctx.userId,
          state.title,
          state.boardGameId,
          state.storeId,
          state.kind,
          state.format,
          state.date,
          state.time,
          state.maxPlayers,
          state.content,
          state.isGame ? 1 : 0,
          now,
          now,
          isStaff ? 1 : 0,
          ctx.userId,
          storeToday(),
          ...validity.params,
        ),
        ctx.env.DB.prepare(
          `INSERT INTO active_registrations
             (id, active_id, user_id, is_watching, create_at)
           SELECT ?, ?, ?, 0, ?
           WHERE EXISTS (SELECT 1 FROM actives WHERE id = ?)`,
        ).bind(registrationId, activeId, ctx.userId, now, activeId),
      ]);
      if (!Number(results[0]?.meta.changes ?? 0))
        await throwActiveWriteFailure(tdb, state);
      if (!Number(results[1]?.meta.changes ?? 0))
        throw new Error("创建者报名写入失败");

      const active = await fetchActiveOrThrow(tdb, activeId);

      await publishEvent(ctx, activeId, {
        type: "ACTIVE_CREATED",
        payload: {
          userId: ctx.userId,
          title: state.title,
          date: state.date,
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
      const registrationId = crypto.randomUUID();
      const now = Date.now();
      const watching = input.isWatching ? 1 : 0;
      const today = storeToday();
      const nowTime = storeNowTime();
      let result: D1Result<unknown>;
      try {
        // One conditional insert covers existence, takedown, duplicate,
        // capacity and start time, then returns the row it wrote (P2-08).
        result = await ctx.env.DB.prepare(
          `INSERT INTO active_registrations
             (id, active_id, user_id, is_watching, create_at)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM actives a
             WHERE a.id = ?
               AND a.hidden_at IS NULL
               AND a.creator_id <> ?
               AND NOT EXISTS (
                 SELECT 1 FROM active_registrations r
                 WHERE r.active_id = a.id AND r.user_id = ?
               )
               AND (? = 1 OR
                 (SELECT COUNT(*) FROM active_registrations r2
                  WHERE r2.active_id = a.id AND r2.is_watching = 0) < a.max_players)
               AND (
                 a.date > ?
                 OR (a.date = ? AND (a.time IS NULL OR a.time > ?))
               )
           )
           RETURNING id, active_id, user_id, is_watching, create_at`,
        )
          .bind(
            registrationId,
            input.activeId,
            ctx.userId,
            watching,
            now,
            input.activeId,
            ctx.userId,
            ctx.userId,
            watching,
            today,
            today,
            nowTime,
          )
          // `.all()` (not `.run()`) is how D1 returns rows produced by a
          // RETURNING clause; run() may report metadata only.
          .all();
      } catch (error) {
        // The unique index is the last line of defence for concurrent
        // duplicate joins; translate it into the same business error.
        if (
          error instanceof Error &&
          /UNIQUE constraint failed: active_registrations/i.test(error.message)
        )
          throw validationError("activeId", "你已经报过名了");
        throw error;
      }

      const inserted = result.results?.[0] as
        | Record<string, unknown>
        | undefined;
      if (!inserted) {
        const active = await tdb.query.activesTable.findFirst({
          where: (a, { eq }) => eq(a.id, input.activeId),
          columns: {
            id: true,
            creator_id: true,
            hidden_at: true,
            max_players: true,
            date: true,
            time: true,
          },
          with: {
            registrations: {
              columns: { user_id: true, is_watching: true },
            },
          },
        });
        if (!active || active.hidden_at) throw notFound("约局不存在或已下架");
        if (active.creator_id === ctx.userId)
          throw validationError("activeId", "发起人不需要报名自己的局");
        if (isScheduleStarted(active.date, active.time, today, nowTime))
          throw validationError("activeId", "这个局已经开始，无法报名");
        if (active.registrations.some((r) => r.user_id === ctx.userId))
          throw validationError("activeId", "你已经报过名了");
        if (
          !input.isWatching &&
          active.registrations.filter((r) => !r.is_watching).length >=
            active.max_players
        )
          throw validationError("activeId", "这个局已经满员");
        throw validationError("activeId", "报名失败，请重试");
      }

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

      const active = await tdb.query.activesTable.findFirst({
        where: (a, { eq }) => eq(a.id, input.activeId),
        columns: { id: true, creator_id: true, title: true },
      });
      if (active)
        await notifyUserSafe(
          tdb,
          active.creator_id,
          {
            type: "ACTIVE_JOIN",
            title: "有人报名了你的局",
            body: `${userInfo?.nickname ?? "一位玩家"}${input.isWatching ? "（围观）" : ""}加入了「${active.title}」`,
            link: `/pages/active/index?id=${input.activeId}`,
          },
          { activeId: input.activeId },
        );

      return toGqlRegistration({
        ...inserted,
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

      const isStaff = hasRole(ctx.role, "staff");
      if (active.creator_id === ctx.userId) {
        // Notifications and the conditional delete share one predicate in a
        // single D1 batch; FK cascade removes registrations (P1-03).
        const results = await ctx.env.DB.batch(
          cancelActiveBatch(ctx.env.DB, {
            where: `actives.id = ?
              AND actives.creator_id = ?
              AND actives.is_system_recommended = 0
              AND (? = 1 OR NOT EXISTS (
                SELECT 1 FROM active_registrations o
                WHERE o.active_id = actives.id
                  AND o.user_id <> actives.creator_id
                  AND o.is_watching = 0
              ))`,
            params: [input.activeId, ctx.userId, isStaff ? 1 : 0],
            title: "约局已取消",
            bodyExpr: `'「' || actives.title || '」已取消'`,
            link: "",
            excludeUserId: ctx.userId,
            now: Date.now(),
          }),
        );
        if (!Number(results[1]?.meta.changes ?? 0)) {
          const blocked = active.registrations.filter(
            (reg) => !reg.is_watching && reg.user_id !== ctx.userId,
          ).length;
          if (blocked > 0)
            throw validationError(
              "activeId",
              `已有 ${blocked} 人报名，请联系门店取消`,
            );
          throw notFound("约局不存在或已下架");
        }

        await publishEvent(ctx, input.activeId, {
          type: "ACTIVE_DELETED",
          payload: { userId: ctx.userId },
        });

        return null;
      }

      // Participant leaves: remove only their registration.
      const removed = await tdb
        .delete(activeRegistrationsTable)
        .where(
          drizzle.and(
            drizzle.eq(activeRegistrationsTable.active_id, input.activeId),
            drizzle.eq(activeRegistrationsTable.user_id, ctx.userId),
          ),
        )
        .returning({ id: activeRegistrationsTable.id });
      if (removed.length === 0)
        throw validationError("activeId", "你没有报名这个局");

      await publishEvent(ctx, input.activeId, {
        type: "PARTICIPANT_LEFT",
        payload: { userId: ctx.userId },
      });

      await notifyUserSafe(
        tdb,
        active.creator_id,
        {
          type: "ACTIVE_LEAVE",
          title: "有人取消了报名",
          body: `有人退出了「${active.title}」`,
          link: `/pages/active/index?id=${input.activeId}`,
        },
        { activeId: input.activeId },
      );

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
      if (active.hidden_at && !isStaff)
        throw validationError("id", "已下架的局不能编辑");
      const kind = (
        (active.game_kind as string | undefined) === "mahjong"
          ? "mahjong"
          : "board"
      ) as "board" | "mahjong";
      const { id, ...fields } = input;

      if (
        fields.title === undefined &&
        fields.content === undefined &&
        fields.date === undefined &&
        fields.time === undefined &&
        fields.maxPlayers === undefined &&
        fields.format === undefined &&
        fields.boardGameId === undefined &&
        fields.isGame === undefined
      )
        throw validationError("input", "No fields to update");

      const registrations = (active.registrations ?? []) as Record<
        string,
        unknown
      >[];
      const joinedCount = registrations.filter(
        (reg) => !reg.is_watching,
      ).length;
      const old = {
        date: active.date as string,
        time: (active.time as string | null) ?? null,
        boardGameId: (active.board_game_id as string | null) ?? null,
      };
      const merged: ActiveState = {
        kind,
        title: (fields.title ?? (active.title as string)).trim(),
        content:
          fields.content !== undefined
            ? fields.content
            : ((active.content as string | null) ?? null),
        format:
          fields.format !== undefined
            ? fields.format?.trim() || null
            : ((active.format as string | null) ?? null),
        date: fields.date ?? (active.date as string),
        time:
          fields.time !== undefined
            ? fields.time
            : ((active.time as string | null) ?? null),
        maxPlayers: fields.maxPlayers ?? (active.max_players as number),
        boardGameId:
          fields.boardGameId !== undefined
            ? fields.boardGameId
            : ((active.board_game_id as string | null) ?? null),
        storeId: (active.store_id as string | null)?.trim() || null,
        isGame: fields.isGame ?? Boolean(active.is_game ?? true),
      };
      await validateActiveState(tdb, merged, {
        joinedCount,
        checkSchedule: fields.date !== undefined || fields.time !== undefined,
      });
      if (
        !isStaff &&
        (fields.title !== undefined || fields.content !== undefined)
      )
        await assertPublicText(ctx, [merged.title, merged.content]);

      const assignments: string[] = ["update_at = ?"];
      const setParams: SqlValue[] = [Date.now()];
      const setField = (column: string, value: string | number | null) => {
        assignments.push(`${column} = ?`);
        setParams.push(value);
      };
      if (fields.title !== undefined) setField("title", merged.title);
      if (fields.format !== undefined) setField("format", merged.format);
      if (fields.boardGameId !== undefined)
        setField("board_game_id", merged.boardGameId);
      if (fields.date !== undefined) setField("date", merged.date);
      if (fields.time !== undefined) setField("time", merged.time);
      if (fields.maxPlayers !== undefined)
        setField("max_players", merged.maxPlayers);
      if (fields.content !== undefined) setField("content", merged.content);
      if (fields.isGame !== undefined)
        setField("is_game", merged.isGame ? 1 : 0);

      // Shared predicate for the update and the "important change" fan-out.
      // Non-staff editors must still own an activity that is not hidden
      // (P2-01) and the capacity guard must hold at write time.
      let where = "actives.id = ?";
      const whereParams: SqlValue[] = [id];
      if (!isStaff) {
        where += " AND actives.creator_id = ? AND actives.hidden_at IS NULL";
        whereParams.push(ctx.userId);
      }
      if (fields.maxPlayers !== undefined) {
        where +=
          " AND ? >= (SELECT COUNT(*) FROM active_registrations WHERE active_registrations.active_id = ? AND active_registrations.is_watching = 0)";
        whereParams.push(fields.maxPlayers, id);
      }
      const validity = activeUpdateValiditySql(
        fields.boardGameId !== undefined,
        merged.boardGameId,
      );
      where += validity.sql;
      whereParams.push(...validity.params);

      const importantChanged =
        merged.date !== old.date ||
        merged.time !== old.time ||
        merged.boardGameId !== old.boardGameId;

      const statements: D1PreparedStatement[] = [];
      if (importantChanged) {
        // Fan out notifications from the same transaction and predicate, so
        // users who joined concurrently still get one and a rejected update
        // cannot leave stray notifications (P1-03).
        statements.push(
          ctx.env.DB.prepare(
            `INSERT INTO user_notifications
               (id, user_id, type, title, body, link, read_at, create_at)
             SELECT lower(hex(randomblob(16))), r.user_id,
                    'ACTIVE_UPDATED', '约局信息有更新',
                    '「' || actives.title || '」的日期、时间或桌游有变化，请查看最新信息',
                    ?, NULL, ?
             FROM actives
             JOIN active_registrations r ON r.active_id = actives.id
             WHERE ${where} AND r.user_id <> ? AND r.is_watching = 0`,
          ).bind(
            `/pages/active/index?id=${id}`,
            Date.now(),
            ...whereParams,
            ctx.userId,
          ),
        );
      }
      statements.push(
        ctx.env.DB.prepare(
          `UPDATE actives SET ${assignments.join(", ")} WHERE ${where}`,
        ).bind(...setParams, ...whereParams),
      );

      const results = await ctx.env.DB.batch(statements);
      const result = results[statements.length - 1];
      if (!Number(result?.meta.changes ?? 0)) {
        const current = await tdb.query.activesTable.findFirst({
          where: (a, { eq }) => eq(a.id, id),
          columns: {
            id: true,
            hidden_at: true,
            creator_id: true,
            store_id: true,
            board_game_id: true,
          },
        });
        if (
          !current ||
          (!isStaff && (current.hidden_at || current.creator_id !== ctx.userId))
        )
          throw notFound("约局不存在或已下架");
        if (current.store_id) {
          const store = await tdb.query.storesTable.findFirst({
            where: (s, { eq }) => eq(s.id, current.store_id as string),
            columns: { id: true, is_active: true },
          });
          if (!store) throw validationError("storeId", "门店不存在");
          if (store.is_active !== 1)
            throw validationError("storeId", "门店暂停营业，暂不能发起约局");
        }
        const targetGameId =
          fields.boardGameId !== undefined
            ? merged.boardGameId
            : ((current.board_game_id as string | null) ?? null);
        if (targetGameId) {
          const game = await tdb.query.boardGamesTable.findFirst({
            where: (g, { eq }) => eq(g.id, targetGameId),
            columns: { id: true, removeDate: true },
          });
          if (!game) throw validationError("boardGameId", "桌游不存在");
          if (game.removeDate?.getTime() !== 0)
            throw validationError(
              "boardGameId",
              "这款桌游已下架，不能发起约局",
            );
          if (current.store_id) {
            const mode = await storeInventoryMode(tdb, current.store_id);
            if (mode === "managed") {
              const stock = await gameStockAtStore(
                tdb,
                current.store_id,
                targetGameId,
              );
              if (stock <= 0)
                throw validationError(
                  "boardGameId",
                  "这家门店目前没有这款桌游的库存",
                );
            }
          }
        }
        if (fields.maxPlayers !== undefined) {
          const joined = await ctx.env.DB.prepare(
            "SELECT COUNT(*) AS n FROM active_registrations WHERE active_id = ? AND is_watching = 0",
          )
            .bind(id)
            .first<{ n: number }>();
          if ((joined?.n ?? 0) > fields.maxPlayers)
            throw validationError("maxPlayers", "名额已变化，请刷新后重试");
        }
        throw validationError("input", "约局信息已变化，请刷新后重试");
      }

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
          notifyUserSafe(
            tdb,
            userId,
            {
              type: "ACTIVE_HIDDEN",
              title: "约局被门店下架",
              body: `「${fresh.title}」已被门店下架${reason ? `：${reason}` : ""}`,
              link: "",
            },
            { activeId: input.id },
          ),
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
      await notifyUserSafe(
        tdb,
        fresh.creator_id as string,
        {
          type: "ACTIVE_RESTORED",
          title: "约局已恢复上架",
          body: `「${fresh.title}」已重新上架`,
          link: `/pages/active/index?id=${input.id}`,
        },
        { activeId: input.id },
      );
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
      const registrations = (active.registrations ?? []) as Record<
        string,
        unknown
      >[];

      // Staff may cancel; creators only when nobody else has a seat. The
      // notification fan-out and the conditional delete share one predicate
      // inside a single D1 batch, so the notified set is exactly the current
      // registration list and a rejected delete sends nothing (P1-03).
      const results = await ctx.env.DB.batch(
        cancelActiveBatch(ctx.env.DB, {
          where: `actives.id = ?
            AND actives.creator_id = ?
            AND (? = 1 OR NOT EXISTS (
              SELECT 1 FROM active_registrations o
              WHERE o.active_id = actives.id
                AND o.user_id <> actives.creator_id
                AND o.is_watching = 0
            ))`,
          params: [input.id, active.creator_id as string, isStaff ? 1 : 0],
          title: "约局已取消",
          bodyExpr: `'「' || actives.title || '」已被取消'`,
          link: "",
          excludeUserId: ctx.userId,
          now: Date.now(),
        }),
      );
      if (!Number(results[1]?.meta.changes ?? 0)) {
        const others = registrations.filter(
          (reg) => !reg.is_watching && reg.user_id !== active.creator_id,
        ).length;
        if (others > 0)
          throw validationError("id", `已有 ${others} 人报名，请联系门店取消`);
        throw notFound("约局不存在或已下架");
      }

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

      const active = await tdb.query.activesTable.findFirst({
        where: (a, { eq }) => eq(a.id, registration.active_id),
        columns: { id: true, title: true, creator_id: true },
      });

      const removed = await tdb
        .delete(activeRegistrationsTable)
        .where(drizzle.eq(activeRegistrationsTable.id, input.registrationId))
        .returning({ id: activeRegistrationsTable.id });
      if (removed.length === 0) throw notFound("报名记录不存在");

      if (active && registration.user_id !== active.creator_id)
        await notifyUserSafe(
          tdb,
          registration.user_id,
          {
            type: "REGISTRATION_REMOVED",
            title: "报名已被门店移除",
            body: `门店移除了你在「${active.title}」的报名`,
            link: "",
          },
          { activeId: registration.active_id },
        );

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
        // One JSON parameter instead of up to 100 ids: the joined relations
        // add their own binds, which would otherwise exceed D1's cap.
        where: (a) =>
          drizzle.sql`${a.id} IN (SELECT value FROM json_each(${JSON.stringify(input.ids)}))`,
        with: {
          boardGame: { columns: { content: false } },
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
            with: {
              user: {
                columns: { id: true },
                with: {
                  userInfo: { columns: { nickname: true, avatar_url: true } },
                },
              },
            },
          },
        },
      });

      const ids = rows.map((row) => row.id);
      // A JSON array keeps the whole batch inside one transaction and one
      // bound parameter, so no id list can approach the D1 100-parameter cap.
      if (ids.length > 0)
        await ctx.env.DB.batch(
          cancelActiveBatch(ctx.env.DB, {
            where: "actives.id IN (SELECT value FROM json_each(?))",
            params: [JSON.stringify(ids)],
            title: "约局已取消",
            bodyExpr: `'「' || actives.title || '」已被门店取消'`,
            link: "",
            // Staff is the operator; the creator is a registrant and must
            // still be notified (P2-10).
            excludeUserId: ctx.userId,
            now: Date.now(),
          }),
        );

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
      const today = storeToday();
      const bounds = activeDateBounds(input.dateRange, today);
      const limit = Math.min(Math.max(input.pagination?.limit ?? 20, 1), 50);
      // The page cursor is the offset of the next page (see nextCursor below).
      // Old web clients only send `cursor`; the miniapp sends `offset`. An
      // explicit offset wins, otherwise a numeric cursor is parsed (P1-05).
      const cursor = input.pagination?.cursor?.trim() ?? "";
      let cursorOffset = 0;
      if (cursor) {
        if (!/^\d{1,7}$/.test(cursor))
          throw validationError("cursor", "分页游标无效");
        cursorOffset = Number(cursor);
        if (!Number.isSafeInteger(cursorOffset) || cursorOffset > 1_000_000)
          throw validationError("cursor", "分页游标无效");
      }
      const offset = input.pagination?.offset ?? cursorOffset;
      if (offset > 1_000_000) throw validationError("offset", "分页偏移过大");
      if (input.dateFrom && !isValidDate(input.dateFrom))
        throw validationError("dateFrom", "开始日期无效");
      if (input.dateTo && !isValidDate(input.dateTo))
        throw validationError("dateTo", "结束日期无效");
      if (input.dateFrom && input.dateTo && input.dateFrom > input.dateTo)
        throw validationError("dateTo", "结束日期不能早于开始日期");
      const from = input.dateFrom ?? (input.showExpired ? null : bounds.from);
      const to = input.dateTo ?? bounds.to;

      const rows = await tdb.query.activesTable.findMany({
        where: (a, { gte, lte, eq, and, isNull }) => {
          const conditions: ReturnType<typeof eq>[] = [];
          conditions.push(isNull(a.hidden_at));
          if (from) conditions.push(gte(a.date, from));
          if (to) conditions.push(lte(a.date, to));
          if (input.storeId) conditions.push(eq(a.store_id, input.storeId));
          if (input.kind) conditions.push(eq(a.game_kind, input.kind));
          return conditions.length > 0 ? and(...conditions) : undefined;
        },
        orderBy: (a, { asc }) => [asc(a.date), asc(a.time), asc(a.id)],
        limit: limit + 1,
        offset,
        with: {
          boardGame: { columns: { content: false } },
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
            with: {
              user: {
                columns: { id: true },
                with: {
                  userInfo: { columns: { nickname: true, avatar_url: true } },
                },
              },
            },
          },
        },
      });
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit);
      return {
        items: (items as Record<string, unknown>[]).map((row) =>
          toGqlActive(row),
        ),
        pageInfo: {
          offset,
          limit,
          total: null,
          nextCursor: hasMore ? String(offset + items.length) : null,
          hasMore,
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
      return toGqlActive(row);
    },
    // 我发起的局：未开始的在前，历史局在后，支持分页。
    async myActives(
      _source: unknown,
      args: { offset?: number; limit?: number },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(
        z.object({
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(50).default(20),
        }),
        args ?? {},
      );
      const tdb = dbFactory(ctx.env.DB);
      const rows = await tdb.query.activesTable.findMany({
        where: (a, { eq, and, isNull }) =>
          and(eq(a.creator_id, ctx.userId), isNull(a.hidden_at)),
        orderBy: (a, { asc }) => [
          drizzle.sql`CASE WHEN ${a.date} >= ${storeToday()} THEN 0 ELSE 1 END`,
          asc(a.date),
          asc(a.time),
          asc(a.id),
        ],
        limit: input.limit,
        offset: input.offset,
        with: {
          boardGame: { columns: { content: false } },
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
            with: {
              user: {
                columns: { id: true },
                with: {
                  userInfo: { columns: { nickname: true, avatar_url: true } },
                },
              },
            },
          },
        },
      });
      return (rows as Record<string, unknown>[]).map((row) => toGqlActive(row));
    },
    async activeParticipants(
      _source: unknown,
      args: { activeId: string },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(activeParticipantsSchema, args);

      const tdb = dbFactory(ctx.env.DB);
      const isStaff = hasRole(ctx.role, "staff");
      const active = await tdb.query.activesTable.findFirst({
        where: (a, { eq }) => eq(a.id, input.activeId),
        columns: { id: true, creator_id: true, hidden_at: true },
        with: { registrations: { columns: { user_id: true } } },
      });
      if (!active || (active.hidden_at && !isStaff))
        throw notFound("约局不存在或已下架");
      const isCreator = active.creator_id === ctx.userId;
      const isParticipant = active.registrations.some(
        (registration) => registration.user_id === ctx.userId,
      );
      // Only the people in the group (plus staff) may read the roster; this
      // also limits who can receive participant UIDs (P2-07).
      if (!isStaff && !isCreator && !isParticipant)
        throw forbidden("只有约局参与者可以查看报名名单");

      const rows = await tdb
        .select({
          id: activeRegistrationsTable.id,
          active_id: activeRegistrationsTable.active_id,
          user_id: activeRegistrationsTable.user_id,
          is_watching: activeRegistrationsTable.is_watching,
          create_at: activeRegistrationsTable.create_at,
          nickname: userInfoTable.nickname,
          avatar_url: userInfoTable.avatar_url,
          uid: userInfoTable.uid,
        })
        .from(activeRegistrationsTable)
        .innerJoin(
          userInfoTable,
          drizzle.eq(userInfoTable.id, activeRegistrationsTable.user_id),
        )
        .where(drizzle.eq(activeRegistrationsTable.active_id, input.activeId));

      return rows.map((row) => toGqlRegistration(row));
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
            boardGame: { columns: { content: false } },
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
              with: {
                user: {
                  columns: { id: true },
                  with: {
                    userInfo: { columns: { nickname: true, avatar_url: true } },
                  },
                },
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

      const todayStr = storeToday();

      // Normalize status filter — actives table has no status column;
      // active = date >= today, expired = date < today
      const statuses = (filter.status ?? []).filter(
        (s): s is string => s != null,
      );
      const hasActive = statuses.includes("active");
      const hasExpired = statuses.includes("expired");

      // Source is resolved with a subquery instead of prefetching staff ids,
      // so the parameter count cannot grow with the staff list (P2-03).
      const rows = await tdb.query.activesTable.findMany({
        where: (a, { eq, like, gte, lt, gt, and }) => {
          const officialCreator = drizzle.sql`EXISTS (
            SELECT 1 FROM "user" u
            WHERE u.id = ${a.creator_id} AND u.role IN ('staff', 'admin')
          )`;
          const conds: ReturnType<typeof eq>[] = [];
          if (filter.kind)
            conds.push(eq(a.game_kind, filter.kind as "board" | "mahjong"));
          if (filter.source === "official") conds.push(officialCreator);
          if (filter.source === "player")
            conds.push(drizzle.sql`NOT ${officialCreator}`);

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
          boardGame: { columns: { content: false } },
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
            with: {
              user: {
                columns: { id: true },
                with: {
                  userInfo: { columns: { nickname: true, avatar_url: true } },
                },
              },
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
