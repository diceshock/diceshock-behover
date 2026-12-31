import type { Database } from "@lib/db";
import { CDN_BASE } from "@/shared/utils/cfImage";

type CoverContent = {
  sch_cover_url?: unknown;
  eng_cover_url?: unknown;
};

function hasUsableGstoneId(gstoneId: unknown): boolean {
  return (
    typeof gstoneId === "number" &&
    Number.isSafeInteger(gstoneId) &&
    gstoneId > 0
  );
}

/**
 * Scraped gstone covers are stored in R2 as gstone-images/<gstone id>.jpg.
 * Return their public CDN URL so clients do not depend on the gstone OSS host.
 */
export function boardGameCoverUrl(
  content: unknown,
  gstoneId?: unknown,
): string | null {
  if (hasUsableGstoneId(gstoneId)) {
    return new URL(`gstone-images/${gstoneId}.jpg`, CDN_BASE).href;
  }
  if (!content || typeof content !== "object") return null;
  const col = content as CoverContent;
  if (typeof col.sch_cover_url === "string" && col.sch_cover_url)
    return col.sch_cover_url;
  if (typeof col.eng_cover_url === "string" && col.eng_cover_url)
    return col.eng_cover_url;
  return null;
}

/**
 * Relational queries exclude the BLOB `content` column (SQLite JSON
 * aggregation rejects BLOBs). Historical games without a usable gstone id
 * still need their scraped content covers, so load that content separately
 * only for those rows. This is a cover-only fallback; clients read full board
 * game content through ownedBoardGame/ownedBoardGames instead of nested
 * summary relations.
 */
export async function hydrateBoardGameCoverContent(
  db: Database,
  boardGames: Array<Record<string, unknown> | null | undefined>,
): Promise<void> {
  const targets = new Map<string, Record<string, unknown>[]>();
  for (const game of boardGames) {
    if (
      !game ||
      typeof game.id !== "string" ||
      game.content != null ||
      hasUsableGstoneId(game.gstone_id ?? game.gstoneId)
    )
      continue;
    const rows = targets.get(game.id) ?? [];
    rows.push(game);
    targets.set(game.id, rows);
  }
  if (targets.size === 0) return;
  const ids = [...targets.keys()];
  // Keep well below D1's bound-parameter cap: a store inventory list is not
  // paginated and can reference many historical games without a gstone id.
  for (let offset = 0; offset < ids.length; offset += 50) {
    const rows = await db.query.boardGamesTable.findMany({
      where: (game, { inArray }) =>
        inArray(game.id, ids.slice(offset, offset + 50)),
      columns: { id: true, content: true },
    });
    for (const row of rows) {
      for (const target of targets.get(row.id) ?? []) {
        target.content = row.content;
      }
    }
  }
}
