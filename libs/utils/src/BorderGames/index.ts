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
  const fetched = chunkResults.flatMap((chunk) => {
    const list = chunk?.data?.game_list;
    if (!Array.isArray(list)) throw new Error("桌游同步返回数据格式异常");
    return list;
  });

  if (!fetched.length) return null;
  const invalid = fetched.find(
    (game) =>
      typeof game.id !== "number" ||
      !Number.isSafeInteger(game.id) ||
      game.id <= 0,
  );
  if (invalid)
    throw new Error(
      `桌游同步数据缺少有效的 gstone id: ${invalid.sch_name ?? invalid.eng_name ?? "未知桌游"}`,
    );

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
  // An empty or already-completed batch must be a no-op: hiding every active
  // row here would wipe the whole shared library on a retried wake call.
  if (incoming.length === 0) return { wake: 0, hidded: 0, clean: 0 };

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
  const canonicalTargets = new Set(targetByBoardId.values());

  // Inventory rows are read only to reject mixed-status conflicts and to know
  // which legacy ids still have stock. The merge itself runs in SQL inside the
  // atomic batch against the live rows, so concurrent quantity edits or
  // deletes cannot be overwritten or lost by stale JS-side calculations.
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
  const inventoryKey = (storeId: string | null, gameId: string | null) =>
    `${storeId ?? ""}\u0000${gameId ?? ""}`;
  const conflictGroups = new Map<
    string,
    { storeId: string | null; targetId: string; statuses: Set<string> }
  >();
  const oldInventoryIds = new Set<string>();
  for (const row of inventoryRows) {
    if (!row.board_game_id) continue;
    const target = targetByBoardId.get(row.board_game_id);
    if (target) oldInventoryIds.add(row.board_game_id);
    const effectiveId = target ?? row.board_game_id;
    if (!canonicalTargets.has(effectiveId)) continue;
    if ((row.quantity ?? 0) <= 0) continue;
    const key = inventoryKey(row.store_id, effectiveId);
    const group = conflictGroups.get(key) ?? {
      storeId: row.store_id,
      targetId: effectiveId,
      statuses: new Set<string>(),
    };
    group.statuses.add(row.status ?? "available");
    conflictGroups.set(key, group);
  }
  for (const group of conflictGroups.values()) {
    if (group.statuses.size > 1)
      throw new Error(
        `门店库存状态冲突，请先人工处理后再同步桌游库（store_id=${group.storeId ?? ""}, board_game_id=${group.targetId}）`,
      );
  }

  const statements: D1PreparedStatement[] = [];
  const addStatement = (query: string, ...params: unknown[]) => {
    statements.push(d1.prepare(query).bind(...params));
  };

  // Refresh in-batch active rows from the staged rows (one set-based pass) and
  // mark them so the hide step below leaves them alone. -1 is only visible
  // inside this atomic batch.
  addStatement(
    `WITH incoming AS (
        SELECT * FROM (
          SELECT n.*, ROW_NUMBER() OVER (
            PARTITION BY n.gstone_id ORDER BY n.id
          ) AS rn
            FROM board_games_table n
           WHERE n.removeDate = ? AND n.gstone_id IS NOT NULL
        ) WHERE rn = 1
     )
     UPDATE board_games_table
        SET sch_name = incoming.sch_name,
            eng_name = incoming.eng_name,
            gstone_rating = incoming.gstone_rating,
            category = incoming.category,
            mode = incoming.mode,
            player_num = incoming.player_num,
            best_player_num = incoming.best_player_num,
            content = incoming.content,
            removeDate = -1
       FROM incoming
      WHERE board_games_table.removeDate = 0
        AND board_games_table.gstone_id = incoming.gstone_id`,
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

  // Move each legacy inventory row into the canonical game row with an upsert
  // evaluated against the live table. The status rule never promotes
  // unavailable stock to available; mixed positive statuses are rejected above
  // and only fall back to "unavailable" if a concurrent writer introduces one.
  for (const oldId of [...oldInventoryIds].sort()) {
    const canonical = targetByBoardId.get(oldId);
    if (!canonical) continue;
    addStatement(
      `INSERT INTO store_inventory
         (id, store_id, board_game_id, quantity, status, notes, created_at)
       SELECT lower(hex(randomblob(16))), store_id, ?, COALESCE(quantity, 0),
              COALESCE(status, 'available'), notes, created_at
         FROM store_inventory
        WHERE board_game_id = ?
       ON CONFLICT(store_id, board_game_id) DO UPDATE SET
         quantity = COALESCE(store_inventory.quantity, 0) + excluded.quantity,
         status = CASE
           WHEN COALESCE(store_inventory.status, 'available') = excluded.status
             OR COALESCE(store_inventory.quantity, 0) <= 0
             THEN excluded.status
           WHEN excluded.quantity <= 0
             THEN COALESCE(store_inventory.status, 'available')
           ELSE 'unavailable'
         END,
         notes = COALESCE(store_inventory.notes, excluded.notes)`,
      canonical,
      oldId,
    );
    addStatement("DELETE FROM store_inventory WHERE board_game_id = ?", oldId);
  }

  // Staged rows for refreshed games were copied into the existing ids above.
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate = ?
        AND gstone_id IS NOT NULL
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
        AND gstone_id IS NOT NULL
        AND id NOT IN (
          SELECT MIN(id) FROM board_games_table
           WHERE removeDate = ? AND gstone_id IS NOT NULL GROUP BY gstone_id
        )`,
    date,
    date,
  );
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate = -1
        AND gstone_id IS NOT NULL
        AND id NOT IN (
          SELECT MIN(id) FROM board_games_table
           WHERE removeDate = -1 AND gstone_id IS NOT NULL GROUP BY gstone_id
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
