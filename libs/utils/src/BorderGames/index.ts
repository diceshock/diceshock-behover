import type { D1Database } from "@cloudflare/workers-types";
import db, { boardGamesTable } from "@lib/db";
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
      ).then(async (response) => {
        if (!response.ok)
          throw new Error(`桌游同步上游请求失败（HTTP ${response.status}）`);
        return response.json();
      }),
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

  console.log(fetched.length, " fetched items added");

  return { fetched };
}

/**
 * Fetch and stage one page range of a sync batch. Chunks must arrive in order;
 * a terminal empty range marks the batch complete only after earlier chunks
 * staged at least one game. Any failure leaves the batch staging/unactivatable.
 */
export async function syncBoardGamesPage(
  d1: D1Database,
  pageFrom: number,
  pageTo: number,
  date: number,
): Promise<number> {
  if (pageTo <= pageFrom) throw new Error("pageTo 必须大于 pageFrom");
  const now = Date.now();
  await d1
    .prepare(
      `INSERT INTO board_game_sync_batches
         (date, status, next_page, total_fetched, created_at, updated_at)
       VALUES (?, 'staging', 0, 0, ?, ?)
       ON CONFLICT(date) DO NOTHING`,
    )
    .bind(date, now, now)
    .run();
  const batch = await d1
    .prepare(
      "SELECT status, next_page FROM board_game_sync_batches WHERE date = ?",
    )
    .bind(date)
    .first<{ status: string; next_page: number }>();
  if (!batch) throw new Error("桌游同步批次创建失败");
  if (batch.status !== "staging")
    throw new Error("桌游同步批次已完成或已失效，请重新同步");
  if (batch.next_page !== pageFrom)
    throw new Error(`同步分页不连续，期望从第 ${batch.next_page} 页开始`);

  const result = await fetchToDb(d1, pageFrom, pageTo, date);
  const count = result?.fetched.length ?? 0;
  const updatedAt = Date.now();
  if (count > 0) {
    const updated = await d1
      .prepare(
        `UPDATE board_game_sync_batches
            SET next_page = ?, total_fetched = total_fetched + ?, updated_at = ?
          WHERE date = ? AND status = 'staging' AND next_page = ?`,
      )
      .bind(pageTo, count, updatedAt, date, pageFrom)
      .run();
    if (!Number(updated.meta.changes ?? 0))
      throw new Error("同步批次状态已变化，请重新同步");
    return count;
  }

  const finished = await d1
    .prepare(
      `UPDATE board_game_sync_batches
          SET status = CASE WHEN total_fetched > 0 THEN 'complete' ELSE 'failed' END,
              next_page = ?, updated_at = ?
        WHERE date = ? AND status = 'staging' AND next_page = ?`,
    )
    .bind(pageTo, updatedAt, date, pageFrom)
    .run();
  if (!Number(finished.meta.changes ?? 0))
    throw new Error("同步批次状态已变化，请重新同步");
  return 0;
}

export async function setDateToCurry(d1: D1Database, date: number) {
  const batch = await d1
    .prepare(
      "SELECT status, total_fetched FROM board_game_sync_batches WHERE date = ?",
    )
    .bind(date)
    .first<{ status: string; total_fetched: number }>();
  // Unknown or already-consumed batches are idempotent no-ops. Incomplete or
  // invalid batches must never touch the active library.
  if (!batch || batch.status === "consumed")
    return { wake: 0, hidded: 0, clean: 0 };
  if (batch.status !== "complete")
    throw new Error("桌游同步批次尚未完成，不能激活新库");
  if (batch.total_fetched <= 0) throw new Error("桌游同步批次没有可激活的数据");

  const incomingResult = await d1
    .prepare("SELECT id, gstone_id FROM board_games_table WHERE removeDate = ?")
    .bind(date)
    .all<{ id: string; gstone_id: number | null }>();
  const incoming = incomingResult.results;
  if (incoming.length !== batch.total_fetched)
    throw new Error("桌游同步暂存数据不完整，请重新同步");
  if (incoming.length === 0 || incoming.some((row) => row.gstone_id == null))
    throw new Error("桌游同步批次缺少有效 gstone 数据，请重新同步");

  const today = Date.now();
  const claimToken = crypto.randomUUID();
  const claimGuard =
    "EXISTS (SELECT 1 FROM board_game_sync_batches WHERE date = ? AND claim_token = ?)";
  const mappingCtes = `
    ranked AS (
      SELECT id, gstone_id, ROW_NUMBER() OVER (
        PARTITION BY gstone_id
        ORDER BY CASE WHEN removeDate = -1 THEN 0 ELSE 1 END, id
      ) AS rn
        FROM board_games_table
       WHERE removeDate IN (-1, ?) AND gstone_id IS NOT NULL
    ),
    canonical AS (
      SELECT gstone_id, id FROM ranked WHERE rn = 1
    ),
    mapping AS (
      SELECT g.id AS old_id, c.id AS canonical_id
        FROM board_games_table g
        JOIN canonical c ON c.gstone_id = g.gstone_id
    )`;

  const statements: D1PreparedStatement[] = [];
  const addStatement = (query: string, ...params: unknown[]) => {
    statements.push(d1.prepare(query).bind(...params));
  };

  // Atomically claim the complete batch. Every following mutation is guarded
  // by this request's claim token, so a concurrent duplicate wake changes 0
  // rows and cannot hide or migrate anything.
  const claimIndex = statements.length;
  addStatement(
    `UPDATE board_game_sync_batches
        SET status = 'consumed', claim_token = ?, updated_at = ?
      WHERE date = ? AND status = 'complete'`,
    claimToken,
    today,
    date,
  );

  // Refresh in-batch active rows from the staged rows in one set-based pass and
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
        AND board_games_table.gstone_id = incoming.gstone_id
        AND ${claimGuard}`,
    date,
    date,
    claimToken,
  );

  const hideIndex = statements.length;
  addStatement(
    `UPDATE board_games_table
        SET removeDate = ?
      WHERE removeDate = 0 AND ${claimGuard}`,
    today,
    date,
    claimToken,
  );

  // Live guard evaluated inside the transaction: positive NULL/unknown status
  // or mixed positive statuses for the same store/game flip the CHECK-
  // constrained guard column, aborting and rolling back the whole batch.
  addStatement(
    `WITH ${mappingCtes}
     UPDATE board_game_sync_batches
        SET guard = 1
      WHERE date = ? AND claim_token = ?
        AND (
          EXISTS (
            SELECT 1 FROM store_inventory si
            JOIN mapping m ON m.old_id = si.board_game_id
            WHERE COALESCE(si.quantity, 0) > 0
              AND (
                si.status IS NULL
                OR si.status NOT IN ('available', 'unavailable', 'damaged')
              )
          )
          OR EXISTS (
            SELECT 1 FROM store_inventory si
            JOIN mapping m ON m.old_id = si.board_game_id
            WHERE COALESCE(si.quantity, 0) > 0
            GROUP BY si.store_id, m.canonical_id
            HAVING COUNT(DISTINCT si.status) > 1
          )
        )`,
    date,
    date,
    claimToken,
  );

  // Repoint player actives (including expired ones) that referenced an older
  // batch row of the same gstone game to the canonical row.
  addStatement(
    `WITH ${mappingCtes}
     UPDATE actives
        SET board_game_id = mapping.canonical_id
       FROM mapping
      WHERE actives.board_game_id = mapping.old_id
        AND mapping.old_id <> mapping.canonical_id
        AND ${claimGuard}`,
    date,
    date,
    claimToken,
  );

  // Move inventory rows with a live upsert; the status rule never promotes
  // unavailable/unknown stock to available. Mixed positive states were already
  // aborted by the live guard above.
  addStatement(
    `WITH ${mappingCtes}
     INSERT INTO store_inventory
       (id, store_id, board_game_id, quantity, status, notes, created_at)
     SELECT lower(hex(randomblob(16))), si.store_id, mapping.canonical_id,
            COALESCE(si.quantity, 0), COALESCE(si.status, 'unknown'),
            si.notes, si.created_at
       FROM store_inventory si
       JOIN mapping ON mapping.old_id = si.board_game_id
      WHERE mapping.old_id <> mapping.canonical_id
        AND ${claimGuard}
     ON CONFLICT(store_id, board_game_id) DO UPDATE SET
       quantity = COALESCE(store_inventory.quantity, 0) + excluded.quantity,
       status = CASE
         WHEN COALESCE(store_inventory.status, 'unknown') = excluded.status
           OR COALESCE(store_inventory.quantity, 0) <= 0
           THEN excluded.status
         WHEN excluded.quantity <= 0
           THEN COALESCE(store_inventory.status, 'unknown')
         ELSE 'unavailable'
       END,
       notes = COALESCE(store_inventory.notes, excluded.notes)`,
    date,
    date,
    claimToken,
  );
  addStatement(
    `WITH ${mappingCtes}
     DELETE FROM store_inventory
      WHERE board_game_id IN (
        SELECT old_id FROM mapping WHERE old_id <> canonical_id
      )
        AND ${claimGuard}`,
    date,
    date,
    claimToken,
  );

  // Staged rows for refreshed games were copied into the existing ids above.
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate = ?
        AND gstone_id IS NOT NULL
        AND gstone_id IN (
          SELECT gstone_id FROM board_games_table
           WHERE removeDate = -1 AND gstone_id IS NOT NULL
        )
        AND ${claimGuard}`,
    date,
    date,
    claimToken,
  );
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate = ?
        AND gstone_id IS NOT NULL
        AND id NOT IN (
          SELECT MIN(id) FROM board_games_table
           WHERE removeDate = ? AND gstone_id IS NOT NULL GROUP BY gstone_id
        )
        AND ${claimGuard}`,
    date,
    date,
    date,
    claimToken,
  );
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate = -1
        AND gstone_id IS NOT NULL
        AND id NOT IN (
          SELECT MIN(id) FROM board_games_table
           WHERE removeDate = -1 AND gstone_id IS NOT NULL GROUP BY gstone_id
        )
        AND ${claimGuard}`,
    date,
    claimToken,
  );

  const wakeIndex = statements.length;
  addStatement(
    `UPDATE board_games_table
        SET removeDate = 0
      WHERE removeDate IN (-1, ?) AND ${claimGuard}`,
    date,
    date,
    claimToken,
  );

  const cleanIndex = statements.length;
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate > 0 AND removeDate < ?
        AND NOT EXISTS (
          SELECT 1 FROM store_inventory si WHERE si.board_game_id = board_games_table.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM actives a WHERE a.board_game_id = board_games_table.id
        )
        AND ${claimGuard}`,
    dayjs().subtract(2, "months").toDate().getTime(),
    date,
    claimToken,
  );
  addStatement(
    `DELETE FROM board_game_sync_batches
      WHERE date <> ? AND updated_at < ?
        AND EXISTS (
          SELECT 1 FROM board_game_sync_batches WHERE date = ? AND claim_token = ?
        )`,
    date,
    dayjs().subtract(2, "months").toDate().getTime(),
    date,
    claimToken,
  );

  let results: D1Result<unknown>[];
  try {
    results = await d1.batch(statements);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("CHECK constraint failed") &&
      message.includes("guard")
    )
      throw new Error("门店库存状态冲突或状态异常，请先人工处理后再同步桌游库");
    throw error;
  }

  const changesAt = (index: number) =>
    Number(results[index]?.meta.changes ?? 0);
  if (changesAt(claimIndex) === 0) return { wake: 0, hidded: 0, clean: 0 };
  const clean = changesAt(cleanIndex);
  const hidded = changesAt(hideIndex);
  const wake = changesAt(wakeIndex);

  console.log(clean, " items clean");
  console.log(hidded, " items hide");

  return { wake, hidded, clean };
}
