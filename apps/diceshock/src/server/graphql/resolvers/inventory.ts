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

      let row: InventoryRow | undefined;
      if (input.id) {
        const existing = await tdb.query.storeInventoryTable.findFirst({
          where: (i, { eq }) => eq(i.id, input.id as string),
          columns: { id: true },
        });
        if (!existing) throw notFound("库存记录不存在");
        [row] = await tdb
          .update(storeInventoryTable)
          .set({
            store_id: input.storeId,
            board_game_id: input.boardGameId,
            quantity: input.quantity,
            status: input.status,
            notes: input.notes ?? null,
          })
          .where(drizzle.eq(storeInventoryTable.id, input.id))
          .returning();
      } else {
        [row] = await tdb
          .insert(storeInventoryTable)
          .values({
            store_id: input.storeId,
            board_game_id: input.boardGameId,
            quantity: input.quantity,
            status: input.status,
            notes: input.notes ?? null,
          })
          .onConflictDoUpdate({
            target: [
              storeInventoryTable.store_id,
              storeInventoryTable.board_game_id,
            ],
            set: {
              quantity: input.quantity,
              status: input.status,
              notes: input.notes ?? null,
            },
          })
          .returning();
      }
      if (!row) throw notFound("库存记录保存失败");
      const freshGame = await tdb.query.boardGamesTable.findFirst({
        where: (g, { eq }) => eq(g.id, input.boardGameId),
      });
      return toEntry(row, freshGame);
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
 * Whether a store has any per-store inventory row at all. Stores seeded before
 * the inventory import keep using the global (web) board-game library.
 */
export async function storeHasInventory(
  tdb: ReturnType<typeof dbFactory>,
  storeId: string,
): Promise<boolean> {
  const row = await tdb.query.storeInventoryTable.findFirst({
    where: (i, { eq }) => eq(i.store_id, storeId),
    columns: { id: true },
  });
  return !!row;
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
