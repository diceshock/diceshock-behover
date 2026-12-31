import type { D1Database } from "@cloudflare/workers-types";
import db, { boardGamesTable, drizzle } from "@lib/db";
import dayjs from "dayjs";
import _ from "lodash";

import type { BoardGameCol } from "./types";

export * from "./types";

const headers = new Headers();
headers.append("Content-Type", "application/x-www-form-urlencoded");

function gameFields(g: BoardGameCol) {
  return {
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
  };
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
      return list as BoardGameCol[];
    }),
  );
  const fetched = chunkResults.flat();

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
    const ids = chunk.map((game) => game.id);
    const existing = await q
      .select()
      .from(boardGamesTable)
      .where(drizzle.inArray(boardGamesTable.gstone_id, ids));
    const byGstone = new Map<number, typeof existing>();
    for (const row of existing) {
      if (row.gstone_id == null) continue;
      const list = byGstone.get(row.gstone_id) ?? [];
      list.push(row);
      byGstone.set(row.gstone_id, list);
    }
    const targetByGstone = new Map<number, string>();
    for (const [gstoneId, rows] of byGstone) {
      const active = rows.find((row) => row.removeDate?.getTime() === 0);
      const fallback = [...rows].sort(
        (a, b) =>
          (b.removeDate?.getTime() ?? 0) - (a.removeDate?.getTime() ?? 0),
      )[0];
      const target = active ?? fallback;
      if (target) targetByGstone.set(gstoneId, target.id);
    }
    for (const game of chunk) {
      const targetId = targetByGstone.get(game.id);
      const fields = gameFields(game);
      if (targetId) {
        await q
          .update(boardGamesTable)
          .set({ ...fields, removeDate: new Date(0) })
          .where(drizzle.eq(boardGamesTable.id, targetId));
      } else {
        const id = crypto.randomUUID();
        await q.insert(boardGamesTable).values({
          id,
          ...fields,
          removeDate: new Date(0),
        });
        targetByGstone.set(game.id, id);
      }
    }
  }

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
