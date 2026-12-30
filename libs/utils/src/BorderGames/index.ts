import type { D1Database } from "@cloudflare/workers-types";
import dayjs from "dayjs";
import _ from "lodash";

import type { BoardGameCol } from "./types";

export * from "./types";

const headers = new Headers();
headers.append("Content-Type", "application/x-www-form-urlencoded");

const MAX_SYNC_PAGE = 100;
const MAX_SAFE_GSTONE_ID = 9007199254740991;
const MAX_DATE_MS = 8640000000000000;

function assertValidSyncDate(date: number): void {
  if (!Number.isSafeInteger(date) || date <= 1 || date > MAX_DATE_MS)
    throw new Error("同步批次日期格式无效");
}

async function fetchBoardGamePage(page: number): Promise<BoardGameCol[]> {
  const response = await fetch(
    "https://www.gstonegames.com/app/other_user_get_game/owned_games/",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ user_id: "124991", page }),
    },
  );
  if (!response.ok)
    throw new Error(`桌游同步上游请求失败（HTTP ${response.status}）`);
  const payload = (await response.json()) as {
    data?: { game_list?: unknown };
  };
  const list = payload?.data?.game_list;
  if (!Array.isArray(list)) throw new Error("桌游同步返回数据格式异常");
  return list as BoardGameCol[];
}

async function fetchBoardGamesPage(
  pageFrom: number,
  pageTo: number,
): Promise<{ games: BoardGameCol[]; terminal: boolean }> {
  const pages = _.range(pageFrom, pageTo);
  const results = await Promise.all(
    pages.map((page) => fetchBoardGamePage(page)),
  );

  const games: BoardGameCol[] = [];
  let firstEmpty = -1;
  for (let index = 0; index < results.length; index += 1) {
    const list = results[index] ?? [];
    if (list.length === 0) {
      if (firstEmpty === -1) firstEmpty = index;
      continue;
    }
    if (firstEmpty !== -1)
      throw new Error("桌游分页在空页之后又返回了数据，已中止同步");
    for (const game of list) {
      if (
        typeof game.id !== "number" ||
        !Number.isSafeInteger(game.id) ||
        game.id <= 0 ||
        game.id > MAX_SAFE_GSTONE_ID
      )
        throw new Error(
          `桌游同步数据缺少有效的 gstone id: ${game.sch_name ?? game.eng_name ?? "未知桌游"}`,
        );
      games.push(game);
    }
  }
  if (firstEmpty === -1) return { games, terminal: false };
  // An empty page at the end of a chunk needs one look-ahead page to confirm
  // that pagination really ended instead of continuing in the next chunk.
  if (firstEmpty === results.length - 1 && pageTo < MAX_SYNC_PAGE) {
    const lookahead = await fetchBoardGamePage(pageTo);
    if (lookahead.length > 0)
      throw new Error("桌游分页在空页之后又返回了数据，已中止同步");
  }
  return { games, terminal: true };
}

function gameInsertValue(g: BoardGameCol, stagedMarker: number): unknown[] {
  return [
    crypto.randomUUID(),
    g.sch_name,
    g.eng_name,
    g.id,
    g.gstone_rating ?? null,
    g.category ? JSON.stringify(g.category) : null,
    g.mode ? JSON.stringify(g.mode) : null,
    JSON.stringify(
      g.player_num
        .map((n, i) => ({ n, i }))
        .filter(({ n }) => n > 0)
        .map(({ i }) => i),
    ),
    JSON.stringify(
      g.player_num
        .map((n, i) => ({ n, i }))
        .filter(({ n }) => n > 1)
        .map(({ i }) => i),
    ),
    new TextEncoder().encode(JSON.stringify(g)),
    stagedMarker,
  ];
}

/**
 * Fetch and stage one page range of a sync batch, claiming the page range and
 * inserting staged rows in the same D1 batch. Chunks must arrive contiguously;
 * an empty page followed by a non-empty page aborts the fetch (and marks the
 * batch failed) before any staged row is written. A chunk containing the first
 * confirmed empty page completes/fails the batch in the same atomic write.
 */
export async function syncBoardGamesPage(
  d1: D1Database,
  pageFrom: number,
  pageTo: number,
  date: number,
): Promise<{ processed: number; status: "staging" | "complete" | "failed" }> {
  assertValidSyncDate(date);
  if (pageTo <= pageFrom) throw new Error("pageTo 必须大于 pageFrom");
  const now = Date.now();
  await d1
    .prepare(
      `INSERT OR IGNORE INTO board_game_sync_batches
         (date, status, next_page, total_fetched, created_at, updated_at)
       VALUES (?, 'staging', 0, 0, ?, ?)`,
    )
    .bind(date, now, now)
    .run();
  const batch = await d1
    .prepare(
      "SELECT status, next_page, total_fetched FROM board_game_sync_batches WHERE date = ?",
    )
    .bind(date)
    .first<{ status: string; next_page: number; total_fetched: number }>();
  if (!batch) throw new Error("桌游同步批次创建失败");
  if (batch.status !== "staging")
    throw new Error("桌游同步批次已完成或已失效，请重新同步");
  if (batch.next_page !== pageFrom)
    throw new Error(`同步分页不连续，期望从第 ${batch.next_page} 页开始`);

  let pageResult: { games: BoardGameCol[]; terminal: boolean };
  try {
    pageResult = await fetchBoardGamesPage(pageFrom, pageTo);
  } catch (error) {
    await d1
      .prepare(
        `UPDATE board_game_sync_batches
            SET status = 'failed', updated_at = ?
          WHERE date = ? AND status = 'staging'`,
      )
      .bind(Date.now(), date)
      .run();
    throw error;
  }
  const { games, terminal } = pageResult;
  const count = games.length;
  const stagedMarker = -date;
  const claimToken = crypto.randomUUID();
  const updatedAt = Date.now();
  const statements: D1PreparedStatement[] = [];

  if (terminal) {
    statements.push(
      d1
        .prepare(
          `UPDATE board_game_sync_batches
              SET next_page = ?, total_fetched = total_fetched + ?,
                  claim_token = ?, updated_at = ?,
                  status = CASE
                    WHEN total_fetched + ? > 0 THEN 'complete'
                    ELSE 'failed'
                  END
            WHERE date = ? AND status = 'staging' AND next_page = ?`,
        )
        .bind(pageTo, count, claimToken, updatedAt, count, date, pageFrom),
    );
  } else {
    statements.push(
      d1
        .prepare(
          `UPDATE board_game_sync_batches
              SET next_page = ?, total_fetched = total_fetched + ?,
                  claim_token = ?, updated_at = ?
            WHERE date = ? AND status = 'staging' AND next_page = ?`,
        )
        .bind(pageTo, count, claimToken, updatedAt, date, pageFrom),
    );
  }

  for (const chunk of _.chunk(games, 5)) {
    const placeholders = chunk
      .map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .join(", ");
    const params = chunk.flatMap((game) => gameInsertValue(game, stagedMarker));
    statements.push(
      d1
        .prepare(
          `WITH incoming
             (id, sch_name, eng_name, gstone_id, gstone_rating, category,
              mode, player_num, best_player_num, content, removeDate)
           AS (VALUES ${placeholders})
           INSERT INTO board_games_table
             (id, sch_name, eng_name, gstone_id, gstone_rating, category,
              mode, player_num, best_player_num, content, removeDate)
           SELECT incoming.id, incoming.sch_name, incoming.eng_name,
                  incoming.gstone_id, incoming.gstone_rating,
                  incoming.category, incoming.mode, incoming.player_num,
                  incoming.best_player_num, incoming.content,
                  incoming.removeDate
             FROM incoming
            WHERE EXISTS (
              SELECT 1 FROM board_game_sync_batches
               WHERE date = ? AND claim_token = ?
            )`,
        )
        .bind(...params, date, claimToken),
    );
  }

  const results = await d1.batch(statements);
  if (!Number(results[0]?.meta.changes ?? 0))
    throw new Error("同步批次状态已变化，请重新同步");
  const status = terminal
    ? batch.total_fetched + count > 0
      ? "complete"
      : "failed"
    : "staging";
  return { processed: count, status };
}

export async function setDateToCurry(d1: D1Database, date: number) {
  assertValidSyncDate(date);
  const batch = await d1
    .prepare(
      "SELECT seq, status, total_fetched FROM board_game_sync_batches WHERE date = ?",
    )
    .bind(date)
    .first<{ seq: number; status: string; total_fetched: number }>();
  // Unknown or already-consumed batches are idempotent no-ops. Incomplete or
  // invalid batches must never touch the active library.
  if (!batch || batch.status === "consumed")
    return { wake: 0, hidded: 0, clean: 0 };
  if (batch.status !== "complete")
    throw new Error("桌游同步批次尚未完成或已失效");

  const stagedMarker = -date;
  const today = Date.now();
  const cutoff = dayjs().subtract(2, "months").toDate().getTime();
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

  // Atomically claim the complete batch after re-validating staged rows,
  // gstone ids, and freshness against newer consumed batches. Every following
  // mutation is guarded by this request's claim token, so a losing concurrent
  // wake or stale batch changes 0 rows and cannot hide or migrate anything.
  const claimIndex = statements.length;
  addStatement(
    `UPDATE board_game_sync_batches
        SET status = 'consumed', claim_token = ?, updated_at = ?
      WHERE date = ? AND status = 'complete' AND total_fetched > 0
        AND total_fetched = (
          SELECT COUNT(*) FROM board_games_table WHERE removeDate = ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM board_games_table
           WHERE removeDate = ?
             AND (
               gstone_id IS NULL
               OR typeof(gstone_id) <> 'integer'
               OR gstone_id <= 0
               OR gstone_id > ${MAX_SAFE_GSTONE_ID}
             )
        )
        AND seq = (
          SELECT MAX(seq) FROM board_game_sync_batches
           WHERE status IN ('complete', 'consumed')
        )`,
    claimToken,
    today,
    date,
    stagedMarker,
    stagedMarker,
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
    stagedMarker,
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
    stagedMarker,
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
    stagedMarker,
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
    stagedMarker,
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
    stagedMarker,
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
    stagedMarker,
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
    stagedMarker,
    stagedMarker,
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
    stagedMarker,
    date,
    claimToken,
  );

  // Fail stale staging/complete batches that are older than the cleanup window
  // before cleaning, so their staged rows cannot be mistaken for active ones.
  addStatement(
    `UPDATE board_game_sync_batches
        SET status = 'failed', updated_at = ?
      WHERE date <> ? AND status IN ('staging', 'complete') AND updated_at < ?
        AND ${claimGuard}`,
    today,
    date,
    cutoff,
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
    cutoff,
    date,
    claimToken,
  );
  // Staged rows use negative markers, so failed/abandoned batches can be
  // cleaned without ever colliding with historical hidden timestamps.
  addStatement(
    `DELETE FROM board_games_table
      WHERE removeDate < -1
        AND NOT EXISTS (
          SELECT 1 FROM board_game_sync_batches b
           WHERE b.date = -board_games_table.removeDate
             AND b.status IN ('staging', 'complete')
        )
        AND NOT EXISTS (
          SELECT 1 FROM store_inventory si WHERE si.board_game_id = board_games_table.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM actives a WHERE a.board_game_id = board_games_table.id
        )
        AND ${claimGuard}`,
    date,
    claimToken,
  );
  addStatement(
    `DELETE FROM board_game_sync_batches
      WHERE date <> ? AND status IN ('consumed', 'failed') AND updated_at < ?
        AND ${claimGuard}`,
    date,
    cutoff,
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
  if (changesAt(claimIndex) === 0) {
    const current = await d1
      .prepare("SELECT status FROM board_game_sync_batches WHERE date = ?")
      .bind(date)
      .first<{ status: string }>();
    if (current?.status === "consumed") return { wake: 0, hidded: 0, clean: 0 };
    throw new Error("桌游同步批次已过期或暂存数据不完整，请重新同步");
  }
  const clean = changesAt(cleanIndex);
  const hidded = changesAt(hideIndex);
  const wake = changesAt(wakeIndex);

  console.log(clean, " items clean");
  console.log(hidded, " items hide");

  return { wake, hidded, clean };
}
