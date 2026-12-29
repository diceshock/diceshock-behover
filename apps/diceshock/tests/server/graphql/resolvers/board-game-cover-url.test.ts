import { expect, it } from "vitest";
import type { GQLContext } from "@/server/graphql/context";
import { usersResolvers } from "@/server/graphql/resolvers/users";
import { boardGameCoverVersion } from "@/server/utils/boardGameCover";
import { createDatabase } from "../../trpg/database";

const sourceCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/202104/c_2382709149161_77c61c62.jpg";

const ownedBoardGames = usersResolvers.Query.ownedBoardGames as unknown as (
  _source: unknown,
  args: { input?: unknown },
  ctx: GQLContext,
) => Promise<Array<{ coverUrl?: string | null }>>;

it("returns absolute mirror URLs from the current environment for published clients", async () => {
  const fixture = createDatabase();
  try {
    fixture.sqlite.exec(`
      CREATE TABLE board_games_table (
        id TEXT PRIMARY KEY,
        sch_name TEXT,
        eng_name TEXT,
        gstone_id INTEGER,
        gstone_rating REAL,
        category TEXT,
        mode TEXT,
        player_num TEXT,
        best_player_num TEXT,
        content BLOB,
        removeDate INTEGER
      );
    `);
    fixture.sqlite
      .prepare(
        "INSERT INTO board_games_table (id, sch_name, eng_name, gstone_id, content, removeDate) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        "game-1",
        "卡坦岛",
        "Catan",
        645,
        JSON.stringify({ sch_cover_url: sourceCover }),
        0,
      );

    const version = boardGameCoverVersion(sourceCover);
    for (const origin of [
      "https://diceshock.com",
      "https://diceshock-behover-preview.hndppt.workers.dev",
    ]) {
      const ctx = {
        db: fixture.db,
        role: "authenticated",
        userId: "test-user",
        preferredStoreId: null,
        env: {
          DB: fixture.d1,
          AUTH_URL: origin,
          KV: {},
        },
      } as unknown as GQLContext;

      const games = await ownedBoardGames(null, { input: {} }, ctx);

      expect(games).toHaveLength(1);
      expect(games[0]?.coverUrl).toBe(
        `${origin}/cdn/gstone-images/645.jpg?v=${version}`,
      );
    }
  } finally {
    fixture.sqlite.close();
  }
});
