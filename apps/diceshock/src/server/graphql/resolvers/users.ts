import dbFactory, {
  boardGamesTable,
  drizzle,
  userBusinessCardTable,
  users,
} from "@lib/db";
import { BoardGame } from "@lib/utils";
import { sql } from "drizzle-orm";
import { z } from "zod/v4";
import {
  setUserDisabled,
  updateUserProfileAtomic,
} from "@/server/services/privilege";
import { boardGameCoverUrl } from "@/server/utils/boardGameCover";
import { mergeByPhone } from "@/server/utils/phoneMerge";
import { updateUserRoleWithAccess } from "../../services/trpg/access";
import type { GQLContext } from "../context";
import { forbidden, notFound, validationError } from "../errors";
import { requireAuth, requireStaff } from "../guards";
import { zodToGraphQLError } from "../validate";
import { storeInventoryMode } from "./inventory";

// ─── Helpers ─────────────────────────────────────────────────────────────

function toIsoString(value: Date | number | null): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return new Date(value).toISOString();
}

async function getUserProfile(ctx: GQLContext, userId: string) {
  const tdb = dbFactory(ctx.env.DB);
  const user = await tdb.query.users.findFirst({
    where: (u, { eq }) => eq(u.id, userId),
    with: { userInfo: true, membershipPlans: true },
  });

  if (!user?.userInfo) return null;

  return {
    id: user.id,
    uid: user.userInfo.uid,
    name: user.name,
    email: user.email,
    image: user.image,
    role: user.role.toUpperCase(),
    disabled: !!user.disabled,
    nickname: user.userInfo.nickname,
    phone: user.userInfo.phone,
    points: user.userInfo.points ?? 0,
    preferredLocale: user.userInfo.preferred_locale,
    preferredStoreId: user.userInfo.preferred_store_id,
    preferredTheme: user.userInfo.preferred_theme,
    meta: user.userInfo.meta ? JSON.stringify(user.userInfo.meta) : null,
    createdAt: toIsoString(user.userInfo.create_at),
    membershipPlans: (user.membershipPlans ?? []).map((plan) => ({
      id: plan.id,
      userId: plan.user_id,
      planType: plan.plan_type.toUpperCase(),
      amount: plan.amount,
      note: plan.note,
      startDate: toIsoString(plan.start_date),
      endDate: toIsoString(plan.end_date),
      createdAt: toIsoString(plan.create_at),
      updatedAt: toIsoString(plan.update_at),
    })),
  };
}

// ─── Zod Schemas ──────────────────────────────────────────────────────────

const upsertBusinessCardSchema = z.object({
  sharePhone: z.boolean().optional().default(false),
  wechat: z.string().nullable().optional(),
  qq: z.string().nullable().optional(),
  customContent: z.string().nullable().optional(),
});

const businessCardSchema = z.object({
  userId: z.string().min(1),
  activeId: z.string().min(1),
});

const participantBusinessCardsSchema = z.object({
  activeId: z.string().min(1),
});

const userSearchSchema = z.object({
  searchWords: z.string().nullable().optional(),
  pagination: z
    .object({
      offset: z.number().int().min(0).optional().default(0),
      limit: z.number().int().min(1).max(100).optional().default(20),
    })
    .optional()
    .default({ offset: 0, limit: 20 }),
});

const userFilterSchema = z.object({
  search: z.string().nullable().optional(),
  role: z.array(z.string()).nullable().optional(),
  store: z.string().nullable().optional(),
  sortBy: z.string().nullable().optional(),
  sortOrder: z.enum(["ASC", "DESC"]).nullable().optional(),
  dateFrom: z.string().nullable().optional(),
  dateTo: z.string().nullable().optional(),
  pagination: z
    .object({
      offset: z.number().int().min(0).optional().default(0),
      limit: z.number().int().min(1).max(100).optional().default(20),
    })
    .optional()
    .default({ offset: 0, limit: 20 }),
});

const userByIdSchema = z.object({
  id: z.string().min(1),
});

const disableUserSchema = z.object({
  id: z.string().min(1),
});

const updateRoleSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["CUSTOMER", "MEMBER", "HOST", "STAFF", "ADMIN"]),
});

const ownedGameFilterSchema = z.object({
  searchWords: z.string().nullable().optional(),
  numOfPlayers: z.number().int().nullable().optional(),
  isBestNumOfPlayers: z.boolean().optional().default(false),
  tags: z.array(z.string()).optional().default([]),
  storeId: z.string().nullable().optional(),
  pagination: z
    .object({
      offset: z.number().int().min(0).optional().default(0),
      limit: z.number().int().min(1).max(100).optional().default(20),
    })
    .optional()
    .default({ offset: 0, limit: 20 }),
});

const ownedGameByIdSchema = z.object({
  id: z.string().min(1),
});

const syncOwnedSchema = z.object({
  pageFrom: z.number().int().min(0),
  pageTo: z.number().int().min(1),
  date: z.string().min(1),
});

const wakeOwnedSchema = z.object({
  date: z.string().min(1),
});

function parseSyncBatchDate(value: string): number {
  const parsed = /^\d+$/.test(value)
    ? Number(value)
    : new Date(value).getTime();
  if (!Number.isSafeInteger(parsed) || parsed <= 1 || parsed > 8640000000000000)
    throw validationError("date", "同步批次日期格式无效");
  return parsed;
}

// ─── TypeDefs ──────────────────────────────────────────────────────────────

export const usersTypeDefs = `
  extend type Query {
    myBusinessCard: BusinessCard
    businessCard(userId: ID!, activeId: ID!): BusinessCard
    participantBusinessCards(activeId: ID!): [BusinessCard!]!
    users(input: UserSearchInput = {}, filter: UserFilterInput): UserListResult!
    user(id: ID!): UserProfile
    ownedBoardGames(input: BoardGameFilterInput = {}): [BoardGameSummary!]!
    ownedBoardGameCount: BoardGameCounts!
    ownedBoardGame(id: ID!): BoardGameSummary
  }

  extend type Mutation {
    upsertBusinessCard(input: UpsertBusinessCardInput!): BusinessCard!
    disableUser(id: ID!): UserProfile!
    updateUserRole(input: UpdateRoleInput!): UserProfile!
    syncOwnedBoardGames(pageFrom: Int!, pageTo: Int!, date: String!): BoardGameSyncResult!
    wakeOwnedBoardGames(date: String!): BoardGameSyncResult!
  }
`;

// ─── Resolvers ─────────────────────────────────────────────────────────────

export const usersResolvers = {
  Query: {
    // ── BusinessCards ───────────────────────────────────────────────

    async myBusinessCard(
      _source: unknown,
      _args: Record<string, never>,
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const tdb = dbFactory(ctx.env.DB);

      const card = await tdb.query.userBusinessCardTable.findFirst({
        where: (c, { eq }) => eq(c.id, ctx.userId),
      });

      const userInfo = await tdb.query.userInfoTable.findFirst({
        where: (info, { eq }) => eq(info.id, ctx.userId),
      });

      if (!userInfo) return null;

      return {
        userId: ctx.userId,
        nickname: userInfo.nickname,
        uid: userInfo.uid,
        sharePhone: card?.share_phone ?? false,
        phone: card?.share_phone ? userInfo.phone : null,
        wechat: card?.wechat ?? null,
        qq: card?.qq ?? null,
        customContent: card?.custom_content ?? null,
        isWatching: null,
        registrationId: null,
        createdAt: card?.create_at ? toIsoString(card.create_at) : null,
        updatedAt: card?.update_at ? toIsoString(card.update_at) : null,
      };
    },

    async businessCard(
      _source: unknown,
      args: { userId: string; activeId: string },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(businessCardSchema, args);
      const tdb = dbFactory(ctx.env.DB);

      // Verify the viewer is part of this active (creator or participant)
      const active = await tdb.query.activesTable.findFirst({
        where: (a, { eq, and }) =>
          and(eq(a.id, input.activeId), eq(a.is_game, true)),
        columns: { creator_id: true },
      });

      if (!active) throw notFound("Active not found or is not a game");

      if (active.creator_id !== ctx.userId) {
        throw forbidden(
          "Only the active creator can view participant business cards",
        );
      }

      const card = await tdb.query.userBusinessCardTable.findFirst({
        where: (c, { eq }) => eq(c.id, input.userId),
      });

      const userInfo = await tdb.query.userInfoTable.findFirst({
        where: (info, { eq }) => eq(info.id, input.userId),
      });

      if (!userInfo) return null;

      return {
        userId: input.userId,
        nickname: userInfo.nickname,
        uid: userInfo.uid,
        sharePhone: card?.share_phone ?? false,
        phone: card?.share_phone ? userInfo.phone : null,
        wechat: card?.wechat ?? null,
        qq: card?.qq ?? null,
        customContent: card?.custom_content ?? null,
        isWatching: null,
        registrationId: null,
        createdAt: card?.create_at ? toIsoString(card.create_at) : null,
        updatedAt: card?.update_at ? toIsoString(card.update_at) : null,
      };
    },

    async participantBusinessCards(
      _source: unknown,
      args: { activeId: string },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(participantBusinessCardsSchema, args);
      const tdb = dbFactory(ctx.env.DB);

      const active = await tdb.query.activesTable.findFirst({
        where: (a, { eq, and }) =>
          and(eq(a.id, input.activeId), eq(a.is_game, true)),
        columns: { creator_id: true },
      });

      if (!active) throw notFound("Active not found or is not a game");

      if (active.creator_id !== ctx.userId) {
        throw forbidden(
          "Only the active creator can view participant business cards",
        );
      }

      const registrations = await tdb.query.activeRegistrationsTable.findMany({
        where: (reg, { eq }) => eq(reg.active_id, input.activeId),
      });

      const participants = await Promise.all(
        registrations.map(async (reg) => {
          const userId = reg.user_id;

          const userInfo = await tdb.query.userInfoTable.findFirst({
            where: (info, { eq }) => eq(info.id, userId),
          });

          if (!userInfo) return null;

          const card = await tdb.query.userBusinessCardTable.findFirst({
            where: (c, { eq }) => eq(c.id, userId),
          });

          return {
            userId,
            nickname: userInfo.nickname,
            uid: userInfo.uid,
            sharePhone: card?.share_phone ?? false,
            phone: card?.share_phone ? userInfo.phone : null,
            wechat: card?.wechat ?? null,
            qq: card?.qq ?? null,
            customContent: card?.custom_content ?? null,
            isWatching: reg.is_watching,
            registrationId: reg.id,
            createdAt: reg.create_at ? toIsoString(reg.create_at) : null,
            updatedAt: card?.update_at ? toIsoString(card.update_at) : null,
          };
        }),
      );

      return participants.filter((p): p is NonNullable<typeof p> => p !== null);
    },

    // ── Users ────────────────────────────────────────────────────────

    async managedUsers(
      _source: unknown,
      args: { input?: unknown; filter?: unknown },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const { input: userInput, filter } = args;

      if (filter) {
        const f = zodToGraphQLError(userFilterSchema, filter ?? {});
        const tdb = dbFactory(ctx.env.DB);
        const { offset, limit } = f.pagination!;
        const trimmedSearch = f.search?.trim();

        let userInfoMatchedIds: string[] | null = null;

        let storeMatchedIds: string[] | null = null;
        if (f.store || f.dateFrom || f.dateTo) {
          const start = f.dateFrom ? new Date(f.dateFrom) : null;
          const end = f.dateTo ? new Date(f.dateTo) : null;
          if (
            (start && Number.isNaN(start.getTime())) ||
            (end && Number.isNaN(end.getTime()))
          ) {
            throw validationError("filter", "Invalid date range");
          }
          if (end) end.setUTCDate(end.getUTCDate() + 1);
          const storeMatches = await tdb.query.userInfoTable.findMany({
            where: (ui, { and, eq, gte, lt }) =>
              and(
                f.store ? eq(ui.preferred_store_id, f.store) : undefined,
                start ? gte(ui.create_at, start) : undefined,
                end ? lt(ui.create_at, end) : undefined,
              ),
            columns: { id: true },
          });
          storeMatchedIds = storeMatches.map((u) => u.id);
          userInfoMatchedIds = storeMatchedIds;
        }

        if (trimmedSearch) {
          const phoneMatches = await tdb.query.userInfoTable.findMany({
            where: (ui, { or, like }) =>
              or(
                like(ui.phone, `%${trimmedSearch}%`),
                like(ui.uid, `%${trimmedSearch}%`),
                like(ui.nickname, `%${trimmedSearch}%`),
              ),
            columns: { id: true },
          });
          const phoneIds = phoneMatches.map((u) => u.id);

          if (trimmedSearch.length >= 8) {
            phoneIds.push(trimmedSearch);
          }

          if (userInfoMatchedIds !== null) {
            const phoneSet = new Set(phoneIds);
            userInfoMatchedIds = userInfoMatchedIds.filter((id) =>
              phoneSet.has(id),
            );
          } else {
            userInfoMatchedIds = phoneIds;
          }
        }

        const countQuery = tdb
          .select({ count: drizzle.count() })
          .from(users)
          .$dynamic();

        const sqlConds: ReturnType<typeof drizzle.and>[] = [];
        if (trimmedSearch) {
          const sConds: ReturnType<typeof drizzle.or>[] = [
            drizzle.like(users.name, `%${trimmedSearch}%`),
            drizzle.like(users.email, `%${trimmedSearch}%`),
          ];
          if (userInfoMatchedIds && userInfoMatchedIds.length > 0) {
            sConds.push(drizzle.inArray(users.id, userInfoMatchedIds));
          }
          sqlConds.push(drizzle.or(...sConds));
        } else if (userInfoMatchedIds !== null) {
          if (userInfoMatchedIds.length === 0) {
            sqlConds.push(drizzle.eq(users.id, "__none__"));
          } else {
            sqlConds.push(drizzle.inArray(users.id, userInfoMatchedIds));
          }
        }
        if (storeMatchedIds !== null) {
          sqlConds.push(
            storeMatchedIds.length
              ? drizzle.inArray(users.id, storeMatchedIds)
              : drizzle.eq(users.id, "__none__"),
          );
        }
        if (f.role?.length) {
          sqlConds.push(
            drizzle.inArray(
              users.role,
              f.role.map(
                (r) => r.toLowerCase() as "customer" | "staff" | "admin",
              ),
            ),
          );
        }
        if (sqlConds.length > 0) {
          countQuery.where(drizzle.and(...sqlConds));
        }

        const [countResult] = await countQuery;
        const total = countResult?.count ?? 0;

        const userList = await tdb.query.users.findMany({
          with: { userInfo: true, membershipPlans: true },
          limit,
          offset,
          where: (u, ops) => {
            const conds: ReturnType<typeof ops.and>[] = [];
            if (trimmedSearch) {
              const searchNameConds: ReturnType<typeof ops.or>[] = [
                ops.like(u.name, `%${trimmedSearch}%`),
                ops.like(u.email, `%${trimmedSearch}%`),
              ];
              if (userInfoMatchedIds && userInfoMatchedIds.length > 0) {
                searchNameConds.push(ops.inArray(u.id, userInfoMatchedIds));
              }
              conds.push(ops.or(...searchNameConds));
            } else if (userInfoMatchedIds !== null) {
              conds.push(
                userInfoMatchedIds.length
                  ? ops.inArray(u.id, userInfoMatchedIds)
                  : ops.eq(u.id, "__none__"),
              );
            }
            if (storeMatchedIds !== null) {
              conds.push(
                storeMatchedIds.length
                  ? ops.inArray(u.id, storeMatchedIds)
                  : ops.eq(u.id, "__none__"),
              );
            }
            if (f.role?.length) {
              conds.push(
                ops.inArray(
                  u.role,
                  f.role.map(
                    (r) => r.toLowerCase() as "customer" | "staff" | "admin",
                  ),
                ),
              );
            }
            if (conds.length === 0) return undefined;
            return ops.and(...conds);
          },
          orderBy: (u, { asc, desc }) => {
            const direction = f.sortOrder === "ASC" ? asc : desc;
            if (f.sortBy === "name") return direction(u.name);
            if (f.sortBy === "role") return direction(u.role);
            if (f.sortBy === "nickname")
              return direction(
                drizzle.sql`(SELECT nickname FROM user_info WHERE id = ${u.id})`,
              );
            if (f.sortBy === "points")
              return direction(
                drizzle.sql`(SELECT points FROM user_info WHERE id = ${u.id})`,
              );
            if (f.sortBy === "createdAt")
              return direction(
                drizzle.sql`(SELECT create_at FROM user_info WHERE id = ${u.id})`,
              );
            return desc(u.id);
          },
        });

        const items = userList.map((user) => {
          const u = user as typeof user & {
            userInfo: {
              uid: string;
              nickname: string;
              phone: string | null;
              preferred_locale: string | null;
              preferred_store_id: string | null;
              create_at: Date | null;
              meta: { auto_nickname?: boolean } | null;
            } | null;
            membershipPlans: Array<{
              id: string;
              user_id: string;
              plan_type: string;
              amount: number | null;
              note: string | null;
              start_date: Date | null;
              end_date: Date | null;
              create_at: Date | null;
              update_at: Date | null;
            }>;
          };

          return {
            id: u.id,
            uid: u.userInfo?.uid ?? null,
            name: u.name,
            email: u.email,
            image: u.image,
            role: u.role.toUpperCase(),
            nickname: u.userInfo?.nickname ?? null,
            phone: u.userInfo?.phone ?? null,
            preferredLocale: u.userInfo?.preferred_locale ?? null,
            preferredStoreId: u.userInfo?.preferred_store_id ?? null,
            meta: u.userInfo?.meta ? JSON.stringify(u.userInfo.meta) : null,
            createdAt: toIsoString(u.userInfo?.create_at ?? null),
            membershipPlans: (u.membershipPlans ?? []).map((plan) => ({
              id: plan.id,
              userId: plan.user_id,
              planType: plan.plan_type.toUpperCase(),
              amount: plan.amount,
              note: plan.note,
              startDate: toIsoString(plan.start_date),
              endDate: toIsoString(plan.end_date),
              createdAt: toIsoString(plan.create_at),
              updatedAt: toIsoString(plan.update_at),
            })),
          };
        });

        return {
          items,
          pageInfo: {
            offset,
            limit,
            total,
            hasMore: offset + limit < total,
          },
        };
      }

      const input = zodToGraphQLError(userSearchSchema, userInput ?? {});
      const tdb = dbFactory(ctx.env.DB);

      const { offset, limit } = input.pagination!;
      const { searchWords } = input;

      let matchingIds: string[] | undefined;

      if (searchWords) {
        const matchingUserInfos = await tdb.query.userInfoTable.findMany({
          where: (ui, { or, like }) =>
            or(
              like(ui.uid, `%${searchWords}%`),
              like(ui.nickname, `%${searchWords}%`),
              like(ui.phone, `%${searchWords}%`),
            ),
          columns: { id: true },
        });

        matchingIds = matchingUserInfos.map((u) => u.id);

        if (searchWords.length >= 8) {
          matchingIds.push(searchWords);
        }
      }

      const queryOptions: Parameters<typeof tdb.query.users.findMany>[0] = {
        with: {
          userInfo: true,
          membershipPlans: true,
        },
        limit,
        offset,
        orderBy: (u, { desc }) => desc(u.id),
      };

      if (matchingIds && matchingIds.length > 0) {
        queryOptions.where = (u, { or, inArray, like }) =>
          or(
            inArray(u.id, matchingIds),
            like(u.name, `%${searchWords}%`),
            like(u.email, `%${searchWords}%`),
          );
      } else if (searchWords) {
        queryOptions.where = (u, { or, like }) =>
          or(
            like(u.name, `%${searchWords}%`),
            like(u.email, `%${searchWords}%`),
          );
      }

      const userList = await tdb.query.users.findMany(queryOptions);

      const items = userList.map((user) => {
        const u = user as typeof user & {
          userInfo: {
            uid: string;
            nickname: string;
            phone: string | null;
            preferred_locale: string | null;
            preferred_store_id: string | null;
            create_at: Date | null;
            meta: { auto_nickname?: boolean } | null;
          } | null;
          membershipPlans: Array<{
            id: string;
            user_id: string;
            plan_type: string;
            amount: number | null;
            note: string | null;
            start_date: Date | null;
            end_date: Date | null;
            create_at: Date | null;
            update_at: Date | null;
          }>;
        };

        return {
          id: u.id,
          uid: u.userInfo?.uid ?? null,
          name: u.name,
          email: u.email,
          image: u.image,
          role: u.role.toUpperCase(),
          nickname: u.userInfo?.nickname ?? null,
          phone: u.userInfo?.phone ?? null,
          preferredLocale: u.userInfo?.preferred_locale ?? null,
          preferredStoreId: u.userInfo?.preferred_store_id ?? null,
          meta: u.userInfo?.meta ? JSON.stringify(u.userInfo.meta) : null,
          createdAt: toIsoString(u.userInfo?.create_at ?? null),
          membershipPlans: (u.membershipPlans ?? []).map((plan) => ({
            id: plan.id,
            userId: plan.user_id,
            planType: plan.plan_type.toUpperCase(),
            amount: plan.amount,
            note: plan.note,
            startDate: toIsoString(plan.start_date),
            endDate: toIsoString(plan.end_date),
            createdAt: toIsoString(plan.create_at),
            updatedAt: toIsoString(plan.update_at),
          })),
        };
      });

      return {
        items,
        pageInfo: {
          offset,
          limit,
          total: null,
          hasMore: items.length === limit,
        },
      };
    },

    async user(_source: unknown, args: { id: string }, ctx: GQLContext) {
      requireStaff(ctx);
      const input = zodToGraphQLError(userByIdSchema, args);
      return getUserProfile(ctx, input.id);
    },

    // ── Owned Games ───────────────────────────────────────────────────

    async ownedBoardGames(
      _source: unknown,
      args: { input?: unknown },
      ctx: GQLContext,
    ) {
      const input = zodToGraphQLError(ownedGameFilterSchema, args.input ?? {});
      const tdb = dbFactory(ctx.env.DB);

      const { offset, limit } = input.pagination!;
      const trimmedSearchWords = input.searchWords?.trim();
      const playerNum = input.isBestNumOfPlayers
        ? undefined
        : (input.numOfPlayers ?? undefined);
      const bestPlayerNum = input.isBestNumOfPlayers
        ? (input.numOfPlayers ?? undefined)
        : undefined;

      // Shared-mode stores keep using the web board-game library. Managed
      // stores filter by their own stock list even when it is empty (out of
      // stock), so deleting the last row never re-opens the shared library.
      // An explicit store that is missing or closed must not fall back to the
      // shared library either: it has no library to show.
      let storeId: string | undefined;
      if (input.storeId !== undefined && input.storeId !== null) {
        const requestedStoreId = input.storeId.trim();
        if (!requestedStoreId) return [];
        const mode = await storeInventoryMode(tdb, requestedStoreId);
        if (!mode) return [];
        storeId = mode === "managed" ? requestedStoreId : undefined;
      }

      const stockRows = storeId
        ? await tdb.query.storeInventoryTable.findMany({
            where: (i, { eq, and, gte }) =>
              and(
                eq(i.store_id, storeId),
                eq(i.status, "available"),
                gte(i.quantity, 1),
              ),
            columns: { board_game_id: true, quantity: true },
          })
        : [];
      const stockMap = new Map<string, number>();
      for (const row of stockRows) {
        if (row.board_game_id)
          stockMap.set(row.board_game_id, row.quantity ?? 0);
      }
      const stockedIds = [...stockMap.keys()];
      if (storeId && stockedIds.length === 0) return [];

      const games = await tdb.query.boardGamesTable.findMany({
        where: (game, { like, or, and, eq }) =>
          and(
            eq(game.removeDate, new Date(0)),
            trimmedSearchWords
              ? or(
                  like(game.sch_name, `%${trimmedSearchWords}%`),
                  like(game.eng_name, `%${trimmedSearchWords}%`),
                )
              : undefined,
            input.tags.includes("PARTY")
              ? or(
                  like(game.category, "%Party%"),
                  like(game.category, "%Puzzle%"),
                )
              : undefined,
            input.tags.includes("RPG")
              ? or(
                  like(game.category, "%American-style%"),
                  like(game.category, "%Role Playing$"),
                )
              : undefined,
            input.tags.includes("SCORE_RACE")
              ? or(
                  like(game.category, "%Euro-style%"),
                  like(game.category, "%Abstract%"),
                )
              : undefined,
            playerNum === undefined
              ? undefined
              : like(game.player_num, `%${playerNum}%`),
            bestPlayerNum === undefined
              ? undefined
              : like(game.best_player_num, `%${bestPlayerNum}%`),
            storeId
              ? drizzle.sql`EXISTS (
                  SELECT 1 FROM store_inventory si
                  WHERE si.board_game_id = ${game.id}
                    AND si.store_id = ${storeId}
                    AND si.status = 'available'
                    AND si.quantity > 0
                )`
              : undefined,
          ),
        limit,
        offset,
        orderBy: (game, { desc }) => desc(game.gstone_rating),
      });

      return games.map((g) => ({
        id: g.id,
        schName: g.sch_name,
        engName: g.eng_name,
        gstoneId: g.gstone_id,
        gstoneRating: g.gstone_rating,
        category: g.category ? JSON.stringify(g.category) : null,
        mode: g.mode ? JSON.stringify(g.mode) : null,
        playerNum: g.player_num ? JSON.stringify(g.player_num) : null,
        bestPlayerNum: g.best_player_num
          ? JSON.stringify(g.best_player_num)
          : null,
        content: g.content ? JSON.stringify(g.content) : null,
        coverUrl: boardGameCoverUrl(g.content, g.gstone_id),
        stock: storeId ? (stockMap.get(g.id) ?? null) : null,
        stocks: [],
        removeDate: g.removeDate ? toIsoString(g.removeDate) : null,
      }));
    },

    async ownedBoardGameCount(
      _source: unknown,
      _args: Record<string, never>,
      ctx: GQLContext,
    ) {
      const tdb = dbFactory(ctx.env.DB);

      const [{ current }] = await tdb
        .select({ current: drizzle.count(boardGamesTable.id) })
        .from(boardGamesTable)
        .where(drizzle.eq(boardGamesTable.removeDate, new Date(0)));

      const [{ removed }] = await tdb
        .select({ removed: drizzle.count(boardGamesTable.id) })
        .from(boardGamesTable)
        .where(drizzle.gt(boardGamesTable.removeDate, new Date(0)));

      const latestGame = await tdb
        .select({ removeDate: boardGamesTable.removeDate })
        .from(boardGamesTable)
        .orderBy(drizzle.desc(boardGamesTable.removeDate))
        .limit(1);

      const latestDate =
        latestGame.length > 0 && latestGame[0]?.removeDate
          ? toIsoString(latestGame[0].removeDate)
          : null;

      return { current, removed, latestDate };
    },

    async ownedBoardGame(
      _source: unknown,
      args: { id: string },
      ctx: GQLContext,
    ) {
      const input = zodToGraphQLError(ownedGameByIdSchema, args);
      const tdb = dbFactory(ctx.env.DB);

      const game = await tdb.query.boardGamesTable.findFirst({
        where: (g, { eq }) => eq(g.id, input.id),
      });

      if (!game) return null;

      const stockRows = await tdb.query.storeInventoryTable.findMany({
        where: (i, { eq }) => eq(i.board_game_id, input.id),
        with: { store: { columns: { id: true, name: true } } },
      });
      const stocks = stockRows
        .filter((row) => row.status === "available" && (row.quantity ?? 0) > 0)
        .map((row) => ({
          storeId: row.store_id,
          storeName: row.store?.name ?? "",
          quantity: row.quantity ?? 0,
          status: row.status ?? "available",
        }));

      return {
        id: game.id,
        schName: game.sch_name,
        engName: game.eng_name,
        gstoneId: game.gstone_id,
        gstoneRating: game.gstone_rating,
        category: game.category ? JSON.stringify(game.category) : null,
        mode: game.mode ? JSON.stringify(game.mode) : null,
        playerNum: game.player_num ? JSON.stringify(game.player_num) : null,
        bestPlayerNum: game.best_player_num
          ? JSON.stringify(game.best_player_num)
          : null,
        content: game.content ? JSON.stringify(game.content) : null,
        coverUrl: boardGameCoverUrl(game.content, game.gstone_id),
        stock: stocks.reduce((sum, row) => sum + row.quantity, 0),
        stocks,
        removeDate: game.removeDate ? toIsoString(game.removeDate) : null,
      };
    },
  },

  Mutation: {
    async updateUser(
      _source: unknown,
      args: { input: unknown },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const input = zodToGraphQLError(
        z.object({
          id: z.string().min(1),
          name: z.string().trim().min(1).optional(),
          nickname: z.string().trim().min(1).optional(),
          phone: z
            .string()
            .regex(/^1[3-9]\d{9}$/)
            .optional(),
        }),
        args.input,
      );
      const tdb = dbFactory(ctx.env.DB);
      const target = await tdb.query.users.findFirst({
        where: (u, { eq }) => eq(u.id, input.id),
        columns: { role: true, disabled: true, auth_version: true },
      });
      if (!target || target.disabled) throw notFound("User not found");
      if (
        ctx.role !== "admin" &&
        (target.role === "admin" || target.role === "staff")
      )
        throw forbidden("Cannot manage a privileged account");
      if (input.phone) {
        const duplicate = await tdb.query.userInfoTable.findFirst({
          where: (ui, { eq }) => eq(ui.phone, input.phone!),
        });
        if (duplicate && duplicate.id !== input.id)
          throw validationError("phone", "Phone already belongs to an account");
        const existingAccount = await tdb.query.accounts.findFirst({
          where: (a, { and, eq }) =>
            and(eq(a.provider, "SMS"), eq(a.providerAccountId, input.phone!)),
        });
        if (existingAccount && existingAccount.userId !== input.id)
          throw validationError("phone", "Phone already belongs to an account");
      }
      if (input.phone) {
        // Admin profile edits must never indirectly trigger the admin-phone
        // whitelist. Granting that role requires addAdminPhone.
        if (typeof ctx.authVersion !== "number")
          throw forbidden("Please sign in again");
        const actorIsAdmin = ctx.role === "admin";
        const actorCondition = sql`EXISTS (
          SELECT 1 FROM "user" a WHERE a.id = ${ctx.userId}
            AND a.disabled = 0 AND a.auth_version = ${ctx.authVersion}
            AND ${actorIsAdmin ? sql`a.role = 'admin'` : sql`a.role = 'staff'`}
        )`;
        const targetCondition = sql`EXISTS (
          SELECT 1 FROM "user" t WHERE t.id = ${input.id}
            AND t.disabled = 0 AND t.role = ${target.role}
            AND t.auth_version = ${target.auth_version}
            AND (${actorIsAdmin} OR ${target.role !== "admin" && target.role !== "staff"})
        )`;
        const adminPhonesRaw = await ctx.env.KV.get("admin_phones");
        let adminPhones: string[] = [];
        try {
          adminPhones = adminPhonesRaw ? JSON.parse(adminPhonesRaw) : [];
        } catch {
          adminPhones = [];
        }
        if (adminPhones.includes(input.phone))
          throw validationError(
            "phone",
            "Admin phones must be managed through admin phone settings",
          );
        await mergeByPhone(ctx.env.DB, ctx.env.KV, input.id, input.phone, {
          rebindPhone: true,
          manageSmsAccount: true,
          suppressAdminPromotion: true,
          rejectConflicts: true,
          profileUpdate: { name: input.name, nickname: input.nickname },
          extraPreConditions: [actorCondition, targetCondition],
        });
      } else if (input.name || input.nickname) {
        if (typeof ctx.authVersion !== "number")
          throw forbidden("Please sign in again");
        await updateUserProfileAtomic(ctx.db, {
          actorId: ctx.userId!,
          actorRole: ctx.role,
          actorVersion: ctx.authVersion,
          targetId: input.id,
          targetRole: target.role,
          targetVersion: target.auth_version,
          name: input.name,
          nickname: input.nickname,
        });
      }
      const profile = await getUserProfile(ctx, input.id);
      if (!profile) throw notFound("User not found");
      return profile;
    },
    // ── BusinessCards ───────────────────────────────────────────────

    async upsertBusinessCard(
      _source: unknown,
      args: { input: unknown },
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      const input = zodToGraphQLError(upsertBusinessCardSchema, args.input);
      const tdb = dbFactory(ctx.env.DB);
      const userId = ctx.userId;

      const existing = await tdb.query.userBusinessCardTable.findFirst({
        where: (card, { eq }) => eq(card.id, userId),
      });

      const updateData = {
        share_phone: input.sharePhone,
        wechat: input.wechat ?? null,
        qq: input.qq ?? null,
        custom_content: input.customContent ?? null,
        update_at: new Date(),
      };

      let card: typeof userBusinessCardTable.$inferSelect;

      if (existing) {
        const [updated] = await tdb
          .update(userBusinessCardTable)
          .set(updateData)
          .where(drizzle.eq(userBusinessCardTable.id, userId))
          .returning();
        card = updated;
      } else {
        const [created] = await tdb
          .insert(userBusinessCardTable)
          .values({
            id: userId,
            ...updateData,
          })
          .returning();
        card = created;
      }

      const userInfo = await tdb.query.userInfoTable.findFirst({
        where: (info, { eq }) => eq(info.id, userId),
      });

      if (!userInfo) throw notFound("User profile not found");

      return {
        userId,
        nickname: userInfo.nickname,
        uid: userInfo.uid,
        sharePhone: card.share_phone,
        phone: card.share_phone ? userInfo.phone : null,
        wechat: card.wechat,
        qq: card.qq,
        customContent: card.custom_content,
        isWatching: null,
        registrationId: null,
        createdAt: card.create_at ? toIsoString(card.create_at) : null,
        updatedAt: card.update_at ? toIsoString(card.update_at) : null,
      };
    },

    // ── Users ────────────────────────────────────────────────────────

    async disableUser(_source: unknown, args: { id: string }, ctx: GQLContext) {
      requireStaff(ctx);
      const input = zodToGraphQLError(disableUserSchema, args);
      const tdb = dbFactory(ctx.env.DB);
      if (input.id === ctx.userId)
        throw forbidden("Cannot disable your own account");
      const target = await tdb.query.users.findFirst({
        where: (u, { eq }) => eq(u.id, input.id),
        columns: { role: true },
      });
      if (!target) throw notFound("User not found");
      if (
        ctx.role !== "admin" &&
        (target.role === "admin" || target.role === "staff")
      )
        throw forbidden("Cannot manage a privileged account");

      // Verify user exists
      const userProfile = await getUserProfile(ctx, input.id);
      if (!userProfile) throw notFound("User not found");

      // Mark user disabled + bump auth_version + revoke sessions atomically.
      await setUserDisabled(ctx.env.DB, input.id, true);

      return { ...userProfile, disabled: true };
    },

    async enableUser(_source: unknown, args: { id: string }, ctx: GQLContext) {
      requireStaff(ctx);
      const input = zodToGraphQLError(disableUserSchema, args);
      const tdb = dbFactory(ctx.env.DB);
      const target = await tdb.query.users.findFirst({
        where: (u, { eq }) => eq(u.id, input.id),
        columns: { role: true },
      });
      if (!target) throw notFound("User not found");
      if (
        ctx.role !== "admin" &&
        (target.role === "admin" || target.role === "staff")
      )
        throw forbidden("Cannot manage a privileged account");
      await setUserDisabled(ctx.env.DB, input.id, false);
      const userProfile = await getUserProfile(ctx, input.id);
      if (!userProfile) throw notFound("User not found");
      return userProfile;
    },

    async updateUserRole(
      _source: unknown,
      args: { input: unknown },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const input = zodToGraphQLError(updateRoleSchema, args.input);

      if (input.id === ctx.userId) {
        throw validationError("input.id", "Cannot modify your own role");
      }

      const tdb = dbFactory(ctx.env.DB);
      const target = await tdb.query.users.findFirst({
        where: (u, { eq }) => eq(u.id, input.id),
        columns: { role: true },
      });
      if (!target) throw notFound("User not found");
      if (
        ctx.role !== "admin" &&
        (["admin", "staff"].includes(target.role) ||
          ["ADMIN", "STAFF"].includes(input.role))
      )
        throw forbidden("Cannot manage a privileged role");

      const nextRole = input.role.toLowerCase() as
        | "customer"
        | "member"
        | "host"
        | "staff"
        | "admin";
      await updateUserRoleWithAccess(
        ctx.db,
        ctx.userId!,
        ctx.role,
        ctx.authVersion,
        input.id,
        nextRole,
      );

      const userProfile = await getUserProfile(ctx, input.id);
      if (!userProfile) throw notFound("User not found");

      return userProfile;
    },

    // ── Owned Games ───────────────────────────────────────────────────

    async syncOwnedBoardGames(
      _source: unknown,
      args: { pageFrom: number; pageTo: number; date: string },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const input = zodToGraphQLError(syncOwnedSchema, args);

      if (input.pageTo <= input.pageFrom)
        throw validationError("pageTo", "pageTo 必须大于 pageFrom");
      if (input.pageTo > 100)
        throw validationError("pageTo", "最多同步 100 页");
      if (input.pageTo - input.pageFrom > 20)
        throw validationError("pageTo", "每次最多同步 20 页");
      const dateValue = parseSyncBatchDate(input.date);

      const result = await BoardGame.syncBoardGamesPage(
        ctx.env.DB,
        input.pageFrom,
        input.pageTo,
        dateValue,
      );

      if (result.status === "failed")
        return {
          success: false,
          message: "未获取到桌游数据，已保留现有桌游库",
          processed: 0,
        };
      return {
        success: true,
        message: result.status === "complete" ? "complete" : "staging",
        processed: result.processed,
      };
    },

    async wakeOwnedBoardGames(
      _source: unknown,
      args: { date: string },
      ctx: GQLContext,
    ) {
      requireStaff(ctx);
      const input = zodToGraphQLError(wakeOwnedSchema, args);

      const dateValue = parseSyncBatchDate(input.date);

      const result = await BoardGame.setDateToCurry(ctx.env.DB, dateValue);

      return {
        success: true,
        message: null,
        processed: result.wake,
      };
    },
  },
};
