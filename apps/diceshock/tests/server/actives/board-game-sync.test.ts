import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GQLContext } from "@/server/graphql/context";
import { activesResolvers } from "@/server/graphql/resolvers/actives";
import { usersResolvers } from "@/server/graphql/resolvers/users";
import { createActiveDatabase } from "./database";

let fixture: ReturnType<typeof createActiveDatabase>;
beforeEach(() => {
  fixture = createActiveDatabase();
});
afterEach(() => {
  vi.unstubAllGlobals();
  fixture.sqlite.close();
});

type Resolver = (
  source: unknown,
  args: unknown,
  ctx: GQLContext,
) => Promise<unknown>;

function context(role = "customer") {
  return {
    db: fixture.db,
    role,
    userId: role === "staff" ? "staff" : "alice",
    preferredStoreId: null,
    env: { DB: fixture.d1, AUTH_URL: "http://127.0.0.1:5173" },
  } as unknown as GQLContext;
}

const create = activesResolvers.Mutation.createActive as unknown as Resolver;
const update = activesResolvers.Mutation.updateActive as unknown as Resolver;
const ownedBoardGames = usersResolvers.Query
  .ownedBoardGames as unknown as Resolver;
const syncOwnedBoardGames = usersResolvers.Mutation
  .syncOwnedBoardGames as unknown as Resolver;
const wakeOwnedBoardGames = usersResolvers.Mutation
  .wakeOwnedBoardGames as unknown as Resolver;

const DAY = 86400000;
function future(days: number): string {
  return new Date(Date.now() + 8 * 3600000 + days * DAY)
    .toISOString()
    .slice(0, 10);
}

function gamePayload(gstoneId: number, name: string) {
  return {
    id: gstoneId,
    sch_name: name,
    eng_name: `${name} EN`,
    gstone_rating: 8.4,
    category: [],
    mode: { eng_domain_value: "", sch_domain_value: "" },
    player_num: [2, 3, 4],
  };
}

function stubGameFetch(gamesByPage: Record<number, ReturnType<typeof gamePayload>[]>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
      return {
        ok: true,
        json: async () => ({
          data: { game_list: gamesByPage[body.page ?? 0] ?? [] },
        }),
      } as unknown as Response;
    }),
  );
}

async function syncPage(date: string, pageFrom = 0, pageTo = 1) {
  return (await syncOwnedBoardGames(
    null,
    { pageFrom, pageTo, date },
    context("staff"),
  )) as { processed: number | null };
}

it("keeps the stable game id, inventory and active references when a game is refreshed", async () => {
  fixture.sqlite.exec(
    "UPDATE board_games_table SET gstone_id=645, sch_name='Old Game' WHERE id='g1'",
  );
  const existing = (await create(
    null,
    {
      input: {
        title: "existing active",
        date: future(7),
        time: "19:30",
        maxPlayers: 4,
        storeId: "s1",
        boardGameId: "g1",
      },
    },
    context(),
  )) as { id: string };

  stubGameFetch({ 0: [gamePayload(645, "Updated Game")] });
  const date = new Date().toISOString();
  const result = await syncPage(date);
  expect(result.processed).toBe(1);
  await wakeOwnedBoardGames(null, { date }, context("staff"));

  expect(
    fixture.sqlite
      .prepare(
        "SELECT id, sch_name, removeDate FROM board_games_table WHERE gstone_id=645",
      )
      .all(),
  ).toEqual([{ id: "g1", sch_name: "Updated Game", removeDate: 0 }]);
  expect(
    fixture.sqlite
      .prepare("SELECT board_game_id, quantity FROM store_inventory WHERE id='inv1'")
      .get(),
  ).toEqual({ board_game_id: "g1", quantity: 2 });
  const games = (await ownedBoardGames(
    null,
    { input: { storeId: "s1", pagination: { offset: 0, limit: 20 } } },
    context(),
  )) as Array<{ id: string; stock: number | null; schName: string | null }>;
  expect(games).toEqual([
    expect.objectContaining({ id: "g1", schName: "Updated Game", stock: 2 }),
  ]);

  await update(
    null,
    { input: { id: existing.id, title: "existing active edited" } },
    context(),
  );
  expect(
    fixture.sqlite
      .prepare("SELECT board_game_id, title FROM actives WHERE id=?")
      .get(existing.id),
  ).toEqual({ board_game_id: "g1", title: "existing active edited" });
  const created = (await create(
    null,
    {
      input: {
        title: "new active",
        date: future(8),
        time: "19:30",
        maxPlayers: 4,
        storeId: "s1",
        boardGameId: "g1",
      },
    },
    context(),
  )) as { id: string };
  expect(created.id).toBeTruthy();
});

it("does not auto-delist games missing from a refresh and tolerates duplicate pages", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    UPDATE board_games_table SET gstone_id=646 WHERE id='g2';
  `);
  stubGameFetch({
    0: [gamePayload(645, "Updated 645")],
    1: [gamePayload(645, "Updated 645")],
  });
  const date = new Date().toISOString();
  const result = await syncPage(date, 0, 2);
  expect(result.processed).toBe(2);
  await wakeOwnedBoardGames(null, { date }, context("staff"));

  const active = fixture.sqlite
    .prepare("SELECT id, sch_name FROM board_games_table WHERE removeDate=0 ORDER BY id")
    .all();
  expect(active).toEqual([
    { id: "g1", sch_name: "Updated 645" },
    { id: "g2", sch_name: "Other Game" },
  ]);
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM board_games_table WHERE gstone_id=645")
      .get(),
  ).toEqual({ n: 1 });
});

it("cleans only old hidden games with no inventory or active references", async () => {
  const old = 1700000000000;
  fixture.sqlite.exec(`
    UPDATE board_games_table SET removeDate=${old} WHERE id='g2';
    INSERT INTO board_games_table(id,sch_name,gstone_id,removeDate)
      VALUES ('g3','Old referenced',647,${old}),('g4','Recent hidden',648,${Date.now() - DAY});
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old','s1','g3',1,'available');
  `);
  const date = new Date().toISOString();
  const result = (await wakeOwnedBoardGames(
    null,
    { date },
    context("staff"),
  )) as { processed: number | null };
  expect(result.processed).toBe(1);
  expect(
    fixture.sqlite
      .prepare("SELECT id FROM board_games_table ORDER BY id")
      .all()
      .map((row) => row.id),
  ).toEqual(["g1", "g3", "g4"]);
});
