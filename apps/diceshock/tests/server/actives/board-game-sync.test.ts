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

function stubGameFetch(games: Record<number, ReturnType<typeof gamePayload>>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
      const game = body.page == null ? undefined : games[body.page];
      return {
        json: async () => ({
          data: { game_list: game ? [game] : [] },
        }),
      } as unknown as Response;
    }),
  );
}

async function runSync(date: number) {
  const iso = new Date(date).toISOString();
  await syncOwnedBoardGames(
    null,
    { pageFrom: 1, pageTo: 2, date: iso },
    context("staff"),
  );
  await wakeOwnedBoardGames(null, { date: iso }, context("staff"));
}

async function listGamesWithStore() {
  return (await ownedBoardGames(
    null,
    { input: { storeId: "s1", pagination: { offset: 0, limit: 20 } } },
    context(),
  )) as Array<{ id: string; schName: string | null; stock: number | null }>;
}

it("keeps the active id and inventory when the same game is re-synced, so existing and new actives still validate", async () => {
  fixture.sqlite.exec(
    "UPDATE board_games_table SET gstone_id=645, sch_name='Old Game', eng_name='Old Game EN' WHERE id='g1'",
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

  stubGameFetch({ 1: gamePayload(645, "Updated Game") });
  const date = Date.now();
  await runSync(date);

  const rows = fixture.sqlite
    .prepare(
      "SELECT id, sch_name, removeDate FROM board_games_table WHERE gstone_id=645",
    )
    .all() as Array<{
    id: string;
    sch_name: string;
    removeDate: number;
  }>;
  expect(rows).toEqual([
    { id: "g1", sch_name: "Updated Game", removeDate: 0 },
  ]);
  expect(
    fixture.sqlite
      .prepare("SELECT board_game_id, quantity FROM store_inventory WHERE id='inv1'")
      .get(),
  ).toEqual({ board_game_id: "g1", quantity: 2 });

  expect(await listGamesWithStore()).toEqual([
    expect.objectContaining({ id: "g1", schName: "Updated Game", stock: 2 }),
  ]);

  // The test SQLite adapter cannot serialize drizzle's blob-json `content`
  // inside a relational JSON query; content is not what this regression checks.
  fixture.sqlite.exec("UPDATE board_games_table SET content=NULL");

  // The existing active still points at the stable game id and can be edited.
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

  // A brand-new active can be created against the same game and store stock.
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

it("migrates inventory and active references from an older hidden batch row to the newly synced row", async () => {
  fixture.sqlite.exec(`
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-646','Old 646','Old 646 EN',646,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old-646','s1','old-646',3,'available');
  `);
  // The old row is already hidden, so seed a historical active directly.
  fixture.sqlite
    .prepare(
      `INSERT INTO actives(id,creator_id,title,board_game_id,store_id,game_kind,date,time,max_players)
       VALUES ('legacy-646','alice','legacy active','old-646','s1','board',?, '19:30', 4)`,
    )
    .run(future(7));

  stubGameFetch({ 1: gamePayload(646, "Game 646") });
  await runSync(Date.now());

  const activeRows = fixture.sqlite
    .prepare(
      "SELECT id, sch_name, removeDate FROM board_games_table WHERE gstone_id=646",
    )
    .all() as Array<{
    id: string;
    sch_name: string;
    removeDate: number;
  }>;
  expect(activeRows).toHaveLength(1);
  const canonical = activeRows[0];
  expect(canonical).toMatchObject({ sch_name: "Game 646", removeDate: 0 });
  expect(canonical?.id).not.toBe("old-646");

  expect(
    fixture.sqlite
      .prepare(
        "SELECT board_game_id, quantity FROM store_inventory WHERE id='inv-old-646'",
      )
      .get(),
  ).toEqual({ board_game_id: canonical?.id, quantity: 3 });
  expect(
    fixture.sqlite
      .prepare("SELECT board_game_id FROM actives WHERE id='legacy-646'")
      .get(),
  ).toEqual({ board_game_id: canonical?.id });

  expect(await listGamesWithStore()).toEqual([
    expect.objectContaining({ id: canonical?.id, schName: "Game 646", stock: 3 }),
  ]);
  fixture.sqlite.exec("UPDATE board_games_table SET content=NULL");
  await update(
    null,
    { input: { id: "legacy-646", title: "legacy active edited" } },
    context(),
  );
  expect(
    fixture.sqlite
      .prepare("SELECT board_game_id, title FROM actives WHERE id='legacy-646'")
      .get(),
  ).toEqual({ board_game_id: canonical?.id, title: "legacy active edited" });
});

it("merges inventory rows when both the active id and a hidden duplicate were stocked", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-645','Old 645','Old 645 EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old-645','s1','old-645',4,'available');
  `);

  stubGameFetch({ 1: gamePayload(645, "Updated Game") });
  await runSync(Date.now());

  const inventory = fixture.sqlite
    .prepare("SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1'")
    .all() as Array<{
    board_game_id: string;
    quantity: number;
    status: string;
  }>;
  expect(inventory).toEqual([
    { board_game_id: "g1", quantity: 6, status: "available" },
  ]);
  expect(await listGamesWithStore()).toEqual([
    expect.objectContaining({ id: "g1", stock: 6 }),
  ]);
});
