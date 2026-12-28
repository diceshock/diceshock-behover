import dbFactory, {
  type boardGamesTable,
  drizzle,
  storeInventoryTable,
} from "@lib/db";
import { z } from "zod/v4";
import type { GQLContext } from "../context";
import { notFound, validationError } from "../errors";
import { requireAuth, requireStaff } from "../guards";
import type { ResolverMap } from "../schema";
import { zodToGraphQLError } from "../validate";

type InventoryRow = typeof storeInventoryTable.$inferSelect;
type GameRow = typeof boardGamesTable.$inferSelect;

function coverUrl(content: unknown): string | null {
  if (!content || typeof content !== "object") return null;
  const col = content as { sch_cover_url?: unknown; eng_cover_url?: unknown };
  if (typeof col.sch_cover_url === "string" && col.sch_cover_url)
    return col.sch_cover_url;
  if (typeof col.eng_cover_url === "string" && col.eng_cover_url)
    return col.eng_cover_url;
  return null;
}

function toGame(game: GameRow | null | undefined) {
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
    coverUrl: coverUrl(game.content),
    stock: null,
    stocks: [],
    removeDate: game.removeDate ? game.removeDate.toISOString() : null,
  };
}

function toEntry(row: InventoryRow, game: GameRow | null | undefined) {
  return {
    id: row.id,
    storeId: row.store_id,
    quantity: row.quantity ?? 0,
    status: row.status ?? "available",
    notes: row.notes ?? null,
    boardGame: toGame(game),
  };
}

const inputSchema = z.object({
  id: z.string().min(1).max(100).nullable().optional(),
  storeId: z.string().min(1).max(100),
  boardGameId: z.string().min(1).max(100),
  quantity: z.number().int().min(0).max(999),
  status: z.enum(["available", "unavailable", "damaged"]).default("available"),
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
        with: { boardGame: true },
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
          columns: { id: true },
        }),
      ]);
      if (!store) throw validationError("storeId", "门店不存在");
      if (!game) throw validationError("boardGameId", "桌游不存在");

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
                SET store_id = ?, board_game_id = ?, quantity = ?, status = ?, notes = ?
              WHERE id = ?`,
          ).bind(
            input.storeId,
            input.boardGameId,
            input.quantity,
            input.status,
            input.notes ?? null,
            input.id,
          ),
          // Only switch stores when the edited row still exists. The source
          // store of a cross-store move stays managed as well.
          ctx.env.DB.prepare(
            `UPDATE stores
                SET inventory_mode = 'managed'
              WHERE id IN (?, ?)
                AND EXISTS (SELECT 1 FROM store_inventory WHERE id = ?)`,
          ).bind(input.storeId, existing.store_id ?? input.storeId, input.id),
        ];
      } else {
        statements = [
          ctx.env.DB.prepare(
            `INSERT INTO store_inventory
               (id, store_id, board_game_id, quantity, status, notes, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(store_id, board_game_id) DO UPDATE SET
               quantity = excluded.quantity,
               status = excluded.status,
               notes = excluded.notes`,
          ).bind(
            crypto.randomUUID(),
            input.storeId,
            input.boardGameId,
            input.quantity,
            input.status,
            input.notes ?? null,
            Date.now(),
          ),
          ctx.env.DB.prepare(
            "UPDATE stores SET inventory_mode = 'managed' WHERE id = ?",
          ).bind(input.storeId),
        ];
      }
      const results = await ctx.env.DB.batch(statements);
      if (!Number(results[0]?.meta.changes ?? 0))
        throw notFound("库存记录保存失败");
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
        const existing = await tdb.query.storeInventoryTable.findFirst({
          where: (i, { eq }) => eq(i.store_id, input.storeId),
          columns: { id: true },
        });
        if (existing)
          throw validationError(
            "mode",
            "请先清空该门店的库存记录，再恢复共享桌游库",
          );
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
 * list, even when that list is empty. Unknown stores fall back to shared.
 */
export async function storeInventoryMode(
  tdb: ReturnType<typeof dbFactory>,
  storeId: string,
): Promise<"shared" | "managed"> {
  const row = await tdb.query.storesTable.findFirst({
    where: (s, { eq }) => eq(s.id, storeId),
    columns: { inventory_mode: true },
  });
  return row?.inventory_mode === "managed" ? "managed" : "shared";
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
