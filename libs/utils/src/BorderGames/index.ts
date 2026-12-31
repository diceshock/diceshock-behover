import type { D1Database } from "@cloudflare/workers-types";
import dayjs from "dayjs";
import _ from "lodash";

export * from "./types";

const headers = new Headers();
headers.append("Content-Type", "application/x-www-form-urlencoded");
const encoder = new TextEncoder();
// schema.graphql exposes gstoneId as GraphQL Int; D1 rows are capped at 2 MB.
const MAX_GSTONE_ID = 2_147_483_647;
const MAX_D1_ROW_BYTES = 2_000_000;
const D1_ROW_OVERHEAD_BYTES = 1024;

type PreparedGame = {
  gstoneId: number;
  fields: {
    sch_name: string | null;
    eng_name: string | null;
    gstone_id: number;
    gstone_rating: number | null;
    category: string;
    mode: string;
    player_num: string;
    best_player_num: string;
    content: Uint8Array;
  };
};

function gameLabel(game: Record<string, unknown>): string {
  if (typeof game.sch_name === "string" && game.sch_name) return game.sch_name;
  if (typeof game.eng_name === "string" && game.eng_name) return game.eng_name;
  if (typeof game.id === "number") return String(game.id);
  return "未知桌游";
}

/** Validate and convert the whole response before the first database write. */
function prepareGame(value: unknown): PreparedGame {
  if (!value || typeof value !== "object")
    throw new Error("桌游同步返回数据格式异常");
  const game = value as Record<string, unknown>;
  const label = gameLabel(game);
  const gstoneId = game.id;
  if (
    typeof gstoneId !== "number" ||
    !Number.isSafeInteger(gstoneId) ||
    gstoneId <= 0 ||
    gstoneId > MAX_GSTONE_ID
  )
    throw new Error(`桌游同步数据的 gstone id 无效或超出范围: ${label}`);
  if (!Array.isArray(game.player_num))
    throw new Error(`桌游同步数据缺少有效的人数配置: ${label}`);
  const players: unknown[] = game.player_num;
  if (
    players.some(
      (count) => typeof count !== "number" || !Number.isFinite(count),
    )
  )
    throw new Error(`桌游同步数据缺少有效的人数配置: ${label}`);
  const numbered = (players as number[]).map((count, index) => ({
    count,
    index,
  }));
  const schName = typeof game.sch_name === "string" ? game.sch_name : null;
  const engName = typeof game.eng_name === "string" ? game.eng_name : null;
  const category = JSON.stringify(game.category ?? null);
  const mode = JSON.stringify(game.mode ?? null);
  const playerNum = JSON.stringify(
    numbered.filter(({ count }) => count > 0).map(({ index }) => index),
  );
  const bestPlayerNum = JSON.stringify(
    numbered.filter(({ count }) => count > 1).map(({ index }) => index),
  );
  const content = encoder.encode(JSON.stringify(game));
  const rowBytes =
    encoder.encode(schName ?? "").length +
    encoder.encode(engName ?? "").length +
    encoder.encode(category).length +
    encoder.encode(mode).length +
    encoder.encode(playerNum).length +
    encoder.encode(bestPlayerNum).length +
    content.length +
    D1_ROW_OVERHEAD_BYTES;
  if (rowBytes > MAX_D1_ROW_BYTES)
    throw new Error(`桌游同步数据超过 D1 单行 2 MB 上限: ${label}`);
  return {
    gstoneId,
    fields: {
      sch_name: schName,
      eng_name: engName,
      gstone_id: gstoneId,
      gstone_rating:
        typeof game.gstone_rating === "number" &&
        Number.isFinite(game.gstone_rating)
          ? game.gstone_rating
          : null,
      category,
      mode,
      player_num: playerNum,
      best_player_num: bestPlayerNum,
      content,
    },
  };
}

function gameValues(game: PreparedGame) {
  const fields = game.fields;
  return [
    fields.sch_name,
    fields.eng_name,
    fields.gstone_id,
    fields.gstone_rating,
    fields.category,
    fields.mode,
    fields.player_num,
    fields.best_player_num,
    fields.content,
  ] as const;
}

async function findTarget(
  d1: D1Database,
  gstoneId: number,
): Promise<{ id: string; active: boolean } | null> {
  const active = await d1
    .prepare(
      `SELECT id FROM board_games_table
        WHERE gstone_id = ? AND removeDate = 0
        ORDER BY id LIMIT 1`,
    )
    .bind(gstoneId)
    .first<{ id: string }>();
  if (active) return { id: active.id, active: true };
  const hidden = await d1
    .prepare(
      `SELECT id FROM board_games_table
        WHERE gstone_id = ? AND (removeDate IS NULL OR removeDate <> 0)
        ORDER BY COALESCE(removeDate, 0) DESC, id LIMIT 1`,
    )
    .bind(gstoneId)
    .first<{ id: string }>();
  return hidden ? { id: hidden.id, active: false } : null;
}

async function updateExisting(
  d1: D1Database,
  game: PreparedGame,
  target: { id: string; active: boolean },
): Promise<boolean> {
  let sql = `UPDATE board_games_table SET
      sch_name = ?, eng_name = ?, gstone_id = ?, gstone_rating = ?,
      category = ?, mode = ?, player_num = ?, best_player_num = ?,
      content = ?, removeDate = 0
    WHERE id = ? AND gstone_id = ?`;
  const params: (string | number | Uint8Array | null)[] = [
    ...gameValues(game),
    target.id,
    game.gstoneId,
  ];
  if (!target.active) {
    sql += ` AND NOT EXISTS (
      SELECT 1 FROM board_games_table active
       WHERE active.gstone_id = ? AND active.removeDate = 0
         AND active.id <> ?
    )`;
    params.push(game.gstoneId, target.id);
  }
  const result = await d1
    .prepare(sql)
    .bind(...params)
    .run();
  return Number(result.meta.changes ?? 0) > 0;
}

async function insertNew(d1: D1Database, game: PreparedGame): Promise<boolean> {
  const result = await d1
    .prepare(
      `INSERT INTO board_games_table
        (id, sch_name, eng_name, gstone_id, gstone_rating, category, mode,
         player_num, best_player_num, content, removeDate)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0
        WHERE NOT EXISTS (
          SELECT 1 FROM board_games_table
           WHERE gstone_id = ? AND removeDate = 0
        )`,
    )
    .bind(crypto.randomUUID(), ...gameValues(game), game.gstoneId)
    .run();
  return Number(result.meta.changes ?? 0) > 0;
}

async function refreshGame(d1: D1Database, game: PreparedGame): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const target = await findTarget(d1, game.gstoneId);
    if (target) {
      if (await updateExisting(d1, game, target)) return;
      continue;
    }
    if (await insertNew(d1, game)) return;
  }
  throw new Error("桌游同步并发写入冲突，请重试");
}

/**
 * Incrementally refresh the owned board-game library by gstone_id. Existing
 * rows keep their stable id (inventory and actives reference it), missing
 * games are never auto-delisted, and duplicate pages cannot remove other
 * games from the library.
 */
export async function fetchToDb(
  d1: D1Database,
  pageFrom: number,
  pageTo: number,
  _date: number,
) {
  const pages = _.range(pageFrom, pageTo);

  const chunkResults = await Promise.all(
    pages.map(async (page) => {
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
      return list;
    }),
  );
  const fetched = chunkResults.flat();

  if (!fetched.length) return null;
  const prepared = fetched.map(prepareGame);
  for (const game of prepared) await refreshGame(d1, game);

  console.log(fetched.length, " fetched items refreshed");
  return { fetched };
}

export async function setDateToCurry(d1: D1Database, _date: number) {
  const cutoff = dayjs().subtract(2, "months").toDate().getTime();
  const result = await d1
    .prepare(
      `DELETE FROM board_games_table
        WHERE removeDate > 0 AND removeDate < ?
          AND NOT EXISTS (
            SELECT 1 FROM store_inventory si
             WHERE si.board_game_id = board_games_table.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM actives a
             WHERE a.board_game_id = board_games_table.id
          )`,
    )
    .bind(cutoff)
    .run();
  const clean = Number(result.meta.changes ?? 0);
  console.log(clean, " items clean");
  return { wake: 0, hidded: 0, clean };
}
