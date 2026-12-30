import type { D1Database } from "@cloudflare/workers-types";
import db, { boardGamesTable, storeInventoryTable } from "@lib/db";
import dayjs from "dayjs";
import _ from "lodash";

import type { BoardGameCol } from "./types";

export * from "./types";

const headers = new Headers();
headers.append("Content-Type", "application/x-www-form-urlencoded");

export async function fetchToDb(
  d1: D1Database,
  pageFrom: number,
  pageTo: number,
  date: number,
) {
  const pages = _.range(pageFrom, pageTo);

  const chunkPromises: Promise<{ data: { game_list: BoardGameCol[] } }>[] =
    pages.map((page) =>
      fetch(
        "https://www.gstonegames.com/app/other_user_get_game/owned_games/",
        {
          method: "POST",
          headers,
          body: JSON.stringify({ user_id: "124991", page }),
        },
      ).then((r) => r.json()),
    );

  const chunkResults = await Promise.all(chunkPromises);
  const fetched = chunkResults.flatMap((c) => c.data.game_list);

  if (!fetched.length) return null;

  const q = await db(d1);

  for (const chunk of _.chunk(fetched, 5)) {
    await q.insert(boardGamesTable).values(
      chunk.map((g) => ({
        sch_name: g.sch_name,
        eng_name: g.eng_name,
        gstone_id: g.id,
        gstone_rating: g.gstone_rating,
        category: g.category,
        mode: g.mode,
        player_num: g.player_num
          .map((n, i) => ({ n, i }))
          .filter(({ n }) => n > 0)
          .map(({ i }) => i),
        best_player_num: g.player_num
          .map((n, i) => ({ n, i }))
          .filter(({ n }) => n > 1)
          .map(({ i }) => i),
        content: g,
        removeDate: new Date(date),
      })),
    );
  }

  console.log(fetched.length, " fetched items add");

  return { fetched };
}

export async function setDateToCurry(d1: D1Database, date: number) {
  const q = await db(d1);
  const today = Date.now();

  // fetchToDb stages a new row per fetched game with removeDate = date. A
  // game that is already active must keep its existing id, otherwise store
  // inventory and player actives silently lose their board-game reference
  // after every sync batch. All id merges below run in one D1 batch so no
  // reader can observe a batch row without its inventory.
  const games = await q
    .select({
      id: boardGamesTable.id,
      gstone_id: boardGamesTable.gstone_id,
      removeDate: boardGamesTable.removeDate,
    })
    .from(boardGamesTable);

  const incoming = games.filter((game) => game.removeDate?.getTime() === date);
  const incomingGstoneIds = new Set<number>();
  for (const game of incoming) {
    if (game.gstone_id != null) incomingGstoneIds.add(game.gstone_id);
  }

  const relatedByGstone = new Map<number, typeof games>();
  for (const game of games) {
    if (game.gstone_id == null || !incomingGstoneIds.has(game.gstone_id))
      continue;
    const related = relatedByGstone.get(game.gstone_id) ?? [];
    related.push(game);
    relatedByGstone.set(game.gstone_id, related);
  }

  // Prefer the currently active row; a genuinely new (or re-listed) game uses
  // the staged row itself. References held by older hidden rows are migrated
  // to that canonical row below.
  const canonicalByGstone = new Map<number, string>();
  for (const gstoneId of incomingGstoneIds) {
    const related = relatedByGstone.get(gstoneId) ?? [];
    const activeIds = related
      .filter((game) => game.removeDate?.getTime() === 0)
      .map((game) => game.id)
      .sort();
    const incomingIds = related
      .filter((game) => game.removeDate?.getTime() === date)
      .map((game) => game.id)
      .sort();
    const canonical = activeIds[0] ?? incomingIds[0];
    if (canonical) canonicalByGstone.set(gstoneId, canonical);
  }
  const targetByBoardId = new Map<string, string>();
  for (const game of games) {
    if (game.gstone_id == null) continue;
    const canonical = canonicalByGstone.get(game.gstone_id);
    if (canonical && canonical !== game.id)
      targetByBoardId.set(game.id, canonical);
  }

  // Inventory rows are small in number; compute their moves/merges in JS so
  // the unique (store_id, board_game_id) constraint can never be violated
  // when an old hidden row is folded back into the active one.
  const inventoryRows = await q
    .select({
      id: storeInventoryTable.id,
      store_id: storeInventoryTable.store_id,
      board_game_id: storeInventoryTable.board_game_id,
      quantity: storeInventoryTable.quantity,
      status: storeInventoryTable.status,
      notes: storeInventoryTable.notes,
    })
    .from(storeInventoryTable);
  type InventoryPlan = (typeof inventoryRows)[number];
  const inventoryKey = (storeId: string | null, gameId: string | null) =>
    `${storeId ?? ""}\u0000${gameId ?? ""}`;
  const inventoryByStoreGame = new Map<string, InventoryPlan>();
  for (const row of inventoryRows) {
    inventoryByStoreGame.set(inventoryKey(row.store_id, row.board_game_id), {
      ...row,
    });
  }
  const movedInventory: { id: string; boardGameId: string }[] = [];
  const mergedInventory = new Map<string, InventoryPlan>();
  const removedInventory: string[] = [];
  for (const row of inventoryRows) {
    if (!row.board_game_id) continue;
    const target = targetByBoardId.get(row.board_game_id);
    if (!target) continue;
    const sourceKey = inventoryKey(row.store_id, row.board_game_id);
    const targetKey = inventoryKey(row.store_id, target);
    const source = inventoryByStoreGame.get(sourceKey);
    if (!source) continue;
    const existing = inventoryByStoreGame.get(targetKey);
    if (existing) {
      existing.quantity = (existing.quantity ?? 0) + (source.quantity ?? 0);
      if (source.status === "available") existing.status = "available";
      if (!existing.notes && source.notes) existing.notes = source.notes;
      inventoryByStoreGame.delete(sourceKey);
      mergedInventory.set(existing.id, existing);
      removedInventory.push(source.id);
      continue;
    }
    inventoryByStoreGame.delete(sourceKey);
    source.board_game_id = target;
    inventoryByStoreGame.set(targetKey, source);
    movedInventory.push({ id: source.id, boardGameId: target });
  }

  const statements: D1PreparedStatement[] = [];
  const addStatement = (query: string, ...params: unknown[]) => {
    statements.push(d1.prepare(query).bind(...params));
  };

  // Refresh in-batch active rows from the staged rows and mark them so the
  // hide step below leaves them alone. -1 is only visible inside this batch.
  addStatement(
    `UPDATE board_games_table
        SET sch_name = (SELECT n.sch_name FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ? ORDER BY n.id LIMIT 1),
            eng_name = (SELECT n.eng_name FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ? ORDER BY n.id LIMIT 1),
            gstone_rating = (SELECT n.gstone_rating FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ? ORDER BY n.id LIMIT 1),
            category = (SELECT n.category FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ? ORDER BY n.id LIMIT 1),
            mode = (SELECT n.mode FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ? ORDER BY n.id LIMIT 1),
            player_num = (SELECT n.player_num FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ? ORDER BY n.id LIMIT 1),
            best_player_num = (SELECT n.best_player_num FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ? ORDER BY n.id LIMIT 1),
            content = (SELECT n.content FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ? ORDER BY n.id LIMIT 1),
            removeDate = -1
      WHERE removeDate = 0
        AND EXISTS (SELECT 1 FROM board_games_table n WHERE n.gstone_id = board_games_table.gstone_id AND n.removeDate = ?)`,
    date,
    date,
    date,
    date,
    date,
    date,
    date,
    date,
    date,
  );

  const hideIndex = statements.length;
  addStatement(
    "UPDATE board_games_table SET removeDate = ? WHERE removeDate = 0",
    today,
  );

  // Repoint player actives (including expired ones) that referenced an older
  // batch row of the same gstone game to the surviving row.
  addStatement(
    `UPDATE actives
        SET board_game_id = (
          SELECT c.id FROM board_games_table c
           WHERE c.gstone_id = (
             SELECT r.gstone_id FROM board_games_table r WHERE r.id = actives.board_game_id
           )
             AND c.removeDate IN (-1, ?)
           ORDER BY CASE WHEN c.removeDate = -1 THEN 0 ELSE 1 END, c.id
           LIMIT 1
        )
      WHERE EXISTS (
        SELECT 1 FROM board_games_table r
         WHERE r.id = actives.board_game_id
           AND r.gstone_id IN (
             SELECT n.gstone_id FROM board_games_table n
              WHERE n.removeDate = ? AND n.gstone_id IS NOT NULL
           )
      )`,
    date,
    date,
  );

  for (const moved of movedInventory) {
    addStatement(
      "UPDATE store_inventory SET board_game_id = ? WHERE id = ?",
      moved.boardGameId,
      moved.id,
    );
  }
  for (const merged of mergedInventory.values()) {
    addStatement(
      "UPDATE store_inventory SET quantity = ?, status = ?, notes = ? WHERE id = ?",
      merged.quantity ?? 0,
      merged.status ?? "available",
      merged.notes,
      merged.id,
    );
  }
  for (const id of removedInventory) {
    addStatement("DELETE FROM store_inventory WHERE id = ?", id);
  }

  // Staged rows for refreshed games were copied into the existing ids above.
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate = ?
        AND EXISTS (
          SELECT 1 FROM board_games_table refreshed
           WHERE refreshed.removeDate = -1
             AND refreshed.gstone_id = board_games_table.gstone_id
        )`,
    date,
  );
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate = ?
        AND id NOT IN (
          SELECT MIN(id) FROM board_games_table WHERE removeDate = ? GROUP BY gstone_id
        )`,
    date,
    date,
  );
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate = -1
        AND id NOT IN (
          SELECT MIN(id) FROM board_games_table WHERE removeDate = -1 GROUP BY gstone_id
        )`,
  );

  const wakeIndex = statements.length;
  addStatement(
    "UPDATE board_games_table SET removeDate = 0 WHERE removeDate IN (-1, ?)",
    date,
  );

  const cleanIndex = statements.length;
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate > 0 AND removeDate < ?
        AND NOT EXISTS (SELECT 1 FROM store_inventory si WHERE si.board_game_id = board_games_table.id)
        AND NOT EXISTS (SELECT 1 FROM actives a WHERE a.board_game_id = board_games_table.id)`,
    dayjs().subtract(2, "months").toDate().getTime(),
  );

  const results = await d1.batch(statements);
  const changesAt = (index: number) =>
    Number(results[index]?.meta.changes ?? 0);
  const clean = changesAt(cleanIndex);
  const hidded = changesAt(hideIndex);
  const wake = changesAt(wakeIndex);

  console.log(clean, " items clean");
  console.log(hidded, " items hide");

  return { wake, hidded, clean };
}
