import dbFactory, {
  type boardGamesTable,
  drizzle,
  storeInventoryTable,
} from "@lib/db";
import { z } from "zod/v4";
import { boardGameCoverUrl } from "@/server/utils/boardGameCover";
import type { GQLContext } from "../context";
import { notFound, validationError } from "../errors";
import { requireAuth, requireStaff } from "../guards";
import type { ResolverMap } from "../schema";
import { zodToGraphQLError } from "../validate";

type InventoryRow = typeof storeInventoryTable.$inferSelect;
type GameRow = typeof boardGamesTable.$inferSelect;
type GameSummaryRow = Omit<GameRow, "content"> & {
  content?: GameRow["content"];
};

function toGame(game: GameSummaryRow | null | undefined) {
  if (!game) return null;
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
    stock: null,
    stocks: [],
    removeDate: game.removeDate ? game.removeDate.toISOString() : null,
  };
}

function toEntry(row: InventoryRow, game: GameSummaryRow | null | undefined) {
  return {
    id: row.id,
    storeId: row.store_id,
    quantity: row.quantity ?? 0,
    status: row.status ?? "unknown",
    notes: row.notes ?? null,
    boardGame: toGame(game),
  };
}

const inputSchema = z.object({
  id: z.string().min(1).max(100).nullable().optional(),
  storeId: z.string().min(1).max(100),
  boardGameId: z.string().min(1).max(100),
  quantity: z.number().int().min(0).max(999),
  status: z.enum(["available", "unavailable", "damaged"]).optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

const inventoryModeSchema = z.object({
  storeId: z.string().min(1).max(100),
  mode: z.enum(["shared", "managed"]),
});

export const inventoryResolvers: ResolverMap = {
  Query: {
    async storeInventory(
      _source: unknown,
      args: Record<string, unknown>,
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      requireStaff(ctx);
      const storeId = zodToGraphQLError(z.string().min(1), args.storeId);
      const tdb = dbFactory(ctx.env.DB);
      const rows = await tdb.query.storeInventoryTable.findMany({
        where: (i, { eq }) => eq(i.store_id, storeId),
        with: { boardGame: { columns: { content: false } } },
        orderBy: (i, { desc }) => desc(i.created_at),
      });
      return rows.map((row) => toEntry(row, row.boardGame));
    },
  },
  Mutation: {
    async upsertStoreInventory(
      _source: unknown,
      args: Record<string, unknown>,
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      requireStaff(ctx);
      const input = zodToGraphQLError(inputSchema, args.input);
      const tdb = dbFactory(ctx.env.DB);
      const [store, game] = await Promise.all([
        tdb.query.storesTable.findFirst({
          where: (s, { eq }) => eq(s.id, input.storeId),
          columns: { id: true },
        }),
        tdb.query.boardGamesTable.findFirst({
          where: (g, { eq }) => eq(g.id, input.boardGameId),
          columns: { id: true, removeDate: true },
        }),
      ]);
      if (!store) throw validationError("storeId", "门店不存在");
      if (!game) throw validationError("boardGameId", "桌游不存在");
      if (game.removeDate?.getTime() !== 0)
        throw validationError(
          "boardGameId",
          "这款桌游已下架或正在同步，暂不能录入库存",
        );
      const statusProvided = input.status !== undefined ? 1 : 0;
      const notesProvided = input.notes !== undefined ? 1 : 0;

      // Every stock write and the target store's switch to managed run in one
      // D1 batch (a single transaction), so a failed mode update can never
      // leave inventory rows behind in a shared-mode store.
      let statements: D1PreparedStatement[];
      if (input.id) {
        const existing = await tdb.query.storeInventoryTable.findFirst({
          where: (i, { eq }) => eq(i.id, input.id as string),
          columns: { id: true, store_id: true },
        });
        if (!existing) throw notFound("库存记录不存在");
        statements = [
          ctx.env.DB.prepare(
            `UPDATE store_inventory
                SET store_id = ?, board_game_id = ?, quantity = ?,
                    status = CASE WHEN ? = 1 THEN ? ELSE status END,
                    notes = CASE WHEN ? = 1 THEN ? ELSE notes END
              WHERE id = ? AND store_id = ?
                AND EXISTS (
                  SELECT 1 FROM board_games_table
                   WHERE id = ? AND removeDate = 0
                )`,
          ).bind(
            input.storeId,
            input.boardGameId,
            input.quantity,
            statusProvided,
            input.status ?? null,
            notesProvided,
            input.notes ?? null,
            input.id,
            existing.store_id,
            input.boardGameId,
          ),
          // Only switch stores when the guarded UPDATE above actually changed
          // the row (changes() is the previous statement's affected count).
          // A stale edit whose source store already moved must not touch the
          // old source (it may have been explicitly restored to shared) or the
          // target. The source store of a successful move stays managed too.
          ctx.env.DB.prepare(
            `UPDATE stores
                SET inventory_mode = 'managed'
              WHERE id IN (?, ?)
                AND changes() > 0`,
          ).bind(input.storeId, existing.store_id ?? input.storeId),
        ];
      } else {
        const existing = await tdb.query.storeInventoryTable.findFirst({
          where: (i, { and, eq }) =>
            and(
              eq(i.store_id, input.storeId),
              eq(i.board_game_id, input.boardGameId),
            ),
          columns: { id: true, status: true },
        });
        if (
          existing &&
          existing.status !== "available" &&
          existing.status !== "unavailable" &&
          existing.status !== "damaged"
        )
          throw validationError(
            "boardGameId",
            "该门店存在状态异常的库存记录，请先编辑原记录并选择合法状态",
          );
        statements = [
          ctx.env.DB.prepare(
            `INSERT INTO store_inventory
               (id, store_id, board_game_id, quantity, status, notes, created_at)
             SELECT ?, ?, ?, ?, COALESCE(?, 'available'), ?, ?
              WHERE EXISTS (
                SELECT 1 FROM board_games_table
                 WHERE id = ? AND removeDate = 0
              )
             ON CONFLICT(store_id, board_game_id) DO UPDATE SET
               quantity = excluded.quantity,
               status = CASE WHEN ? = 1 THEN excluded.status ELSE store_inventory.status END,
               notes = CASE WHEN ? = 1 THEN excluded.notes ELSE store_inventory.notes END`,
          ).bind(
            crypto.randomUUID(),
            input.storeId,
            input.boardGameId,
            input.quantity,
            input.status ?? null,
            input.notes ?? null,
            Date.now(),
            input.boardGameId,
            statusProvided,
            notesProvided,
          ),
          ctx.env.DB.prepare(
            `UPDATE stores
                SET inventory_mode = 'managed'
              WHERE id = ? AND changes() > 0`,
          ).bind(input.storeId),
        ];
      }
      const results = await ctx.env.DB.batch(statements);
      if (!Number(results[0]?.meta.changes ?? 0)) {
        if (input.id) {
          const current = await tdb.query.storeInventoryTable.findFirst({
            where: (i, { eq }) => eq(i.id, input.id as string),
            columns: { id: true },
          });
          if (current)
            throw validationError("storeId", "库存记录已变化，请刷新后重试");
          throw notFound("库存记录不存在");
        }
        const fresh = await tdb.query.boardGamesTable.findFirst({
          where: (g, { eq }) => eq(g.id, input.boardGameId),
          columns: { id: true, removeDate: true },
        });
        if (fresh?.removeDate?.getTime() !== 0)
          throw validationError(
            "boardGameId",
            "这款桌游已下架或正在同步，暂不能录入库存",
          );
        throw notFound("库存记录保存失败");
      }
      const row = await tdb.query.storeInventoryTable.findFirst({
        where: (i, { and, eq }) =>
          and(
            eq(i.store_id, input.storeId),
            eq(i.board_game_id, input.boardGameId),
          ),
      });
      if (!row) throw notFound("库存记录保存失败");
      const freshGame = await tdb.query.boardGamesTable.findFirst({
        where: (g, { eq }) => eq(g.id, input.boardGameId),
      });
      return toEntry(row, freshGame);
    },
    async setStoreInventoryMode(
      _source: unknown,
      args: Record<string, unknown>,
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      requireStaff(ctx);
      const input = zodToGraphQLError(inventoryModeSchema, args);
      const tdb = dbFactory(ctx.env.DB);
      const store = await tdb.query.storesTable.findFirst({
        where: (s, { eq }) => eq(s.id, input.storeId),
        columns: { id: true },
      });
      if (!store) throw validationError("storeId", "门店不存在");
      if (input.mode === "managed") {
        await ctx.env.DB.prepare(
          "UPDATE stores SET inventory_mode = 'managed' WHERE id = ?",
        )
          .bind(input.storeId)
          .run();
        return { success: true };
      }
      // Atomic guard: a concurrent first inventory insert either wins (the
      // NOT EXISTS check fails and we report) or happens after this UPDATE
      // (which itself switches the store back to managed).
      const result = await ctx.env.DB.prepare(
        `UPDATE stores
            SET inventory_mode = 'shared'
          WHERE id = ?
            AND NOT EXISTS (
              SELECT 1 FROM store_inventory WHERE store_id = stores.id
            )`,
      )
        .bind(input.storeId)
        .run();
      if (!Number(result.meta.changes ?? 0)) {
        const [storeNow, existing] = await Promise.all([
          tdb.query.storesTable.findFirst({
            where: (s, { eq }) => eq(s.id, input.storeId),
            columns: { inventory_mode: true },
          }),
          tdb.query.storeInventoryTable.findFirst({
            where: (i, { eq }) => eq(i.store_id, input.storeId),
            columns: { id: true },
          }),
        ]);
        if (!storeNow) throw validationError("storeId", "门店不存在");
        if (existing)
          throw validationError(
            "mode",
            "请先清空该门店的库存记录，再恢复共享桌游库",
          );
        // Empty inventory alone is not proof of success: the store may still
        // be managed because its last row was deleted after our UPDATE missed.
        if (storeNow.inventory_mode !== "shared")
          throw validationError("mode", "门店库存模式已变化，请重试");
        // The store is already shared with no stock rows: idempotent success.
      }
      return { success: true };
    },
    async removeStoreInventory(
      _source: unknown,
      args: Record<string, unknown>,
      ctx: GQLContext,
    ) {
      requireAuth(ctx);
      requireStaff(ctx);
      const id = zodToGraphQLError(z.string().min(1), args.id);
      const tdb = dbFactory(ctx.env.DB);
      const deleted = await tdb
        .delete(storeInventoryTable)
        .where(drizzle.eq(storeInventoryTable.id, id))
        .returning({ id: storeInventoryTable.id });
      if (deleted.length === 0) throw notFound("库存记录不存在");
      return { success: true };
    },
  },
};

/**
 * Explicit board-game inventory mode for a store. "shared" keeps using the
 * global (web) board-game library; "managed" means the store owns its stock
 * list, even when that list is empty. Missing or inactive stores return null
 * so callers never treat an invalid store as the shared library.
 */
export async function storeInventoryMode(
  tdb: ReturnType<typeof dbFactory>,
  storeId: string,
): Promise<"shared" | "managed" | null> {
  const row = await tdb.query.storesTable.findFirst({
    where: (s, { eq }) => eq(s.id, storeId),
    columns: { inventory_mode: true, is_active: true },
  });
  if (row?.is_active !== 1) return null;
  return row.inventory_mode === "managed" ? "managed" : "shared";
}

/** Exposed for createActive: is this game stocked at the store? */
export async function gameStockAtStore(
  tdb: ReturnType<typeof dbFactory>,
  storeId: string,
  boardGameId: string,
): Promise<number> {
  const row = await tdb.query.storeInventoryTable.findFirst({
    where: (i, { and, eq }) =>
      and(eq(i.store_id, storeId), eq(i.board_game_id, boardGameId)),
    columns: { quantity: true, status: true },
  });
  if (row?.status !== "available") return 0;
  return row.quantity ?? 0;
}
