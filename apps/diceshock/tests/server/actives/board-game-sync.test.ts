import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GQLContext } from "@/server/graphql/context";
import { activesResolvers } from "@/server/graphql/resolvers/actives";
import { inventoryResolvers } from "@/server/graphql/resolvers/inventory";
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
const storeInventory = inventoryResolvers.Query
  .storeInventory as unknown as Resolver;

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
        ok: true,
        json: async () => ({
          data: { game_list: game ? [game] : [] },
        }),
      } as unknown as Response;
    }),
  );
}

function stubGameFetchList(games: ReturnType<typeof gamePayload>[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
      return {
        ok: true,
        json: async () => ({
          data: { game_list: body.page === 0 ? games : [] },
        }),
      } as unknown as Response;
    }),
  );
}

async function runSync(date: number, endPage = 1) {
  const iso = new Date(date).toISOString();
  await syncOwnedBoardGames(
    null,
    { pageFrom: 0, pageTo: endPage, date: iso },
    context("staff"),
  );
  // A terminal empty chunk marks the batch complete.
  await syncOwnedBoardGames(
    null,
    { pageFrom: endPage, pageTo: endPage + 1, date: iso },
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

  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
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
  const stockEntries = (await storeInventory(
    null,
    { storeId: "s1" },
    context("staff"),
  )) as Array<{ boardGame: { id: string } | null }>;
  expect(stockEntries).toHaveLength(1);
  expect(stockEntries[0]?.boardGame?.id).toBe("g1");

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

  stubGameFetch({ 0: gamePayload(646, "Game 646") });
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
        "SELECT board_game_id, quantity FROM store_inventory WHERE board_game_id=?",
      )
      .get(canonical?.id),
  ).toEqual({ board_game_id: canonical?.id, quantity: 3 });
  expect(
    fixture.sqlite
      .prepare("SELECT id FROM store_inventory WHERE id='inv-old-646'")
      .get(),
  ).toBeUndefined();
  expect(
    fixture.sqlite
      .prepare("SELECT board_game_id FROM actives WHERE id='legacy-646'")
      .get(),
  ).toEqual({ board_game_id: canonical?.id });

  expect(await listGamesWithStore()).toEqual([
    expect.objectContaining({ id: canonical?.id, schName: "Game 646", stock: 3 }),
  ]);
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

  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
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

it("treats empty, unknown and repeated wake batches as no-ops so the library stays active", async () => {
  fixture.sqlite.exec(
    "UPDATE board_games_table SET gstone_id=645 WHERE id='g1'",
  );
  const activeIds = () =>
    (
      fixture.sqlite
        .prepare(
          "SELECT id FROM board_games_table WHERE removeDate=0 ORDER BY id",
        )
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
  const gameCount = () =>
    (
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM board_games_table")
        .get() as { n: number }
    ).n;
  expect(activeIds()).toEqual(["g1", "g2"]);

  const date = Date.now();
  await wakeOwnedBoardGames(
    null,
    { date: new Date(date + 1000).toISOString() },
    context("staff"),
  );
  expect(activeIds()).toEqual(["g1", "g2"]);

  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const iso = new Date(date).toISOString();
  const result = (await syncOwnedBoardGames(
    null,
    { pageFrom: 0, pageTo: 1, date: iso },
    context("staff"),
  )) as { processed: number | null };
  expect(result.processed).toBe(1);
  const terminal = (await syncOwnedBoardGames(
    null,
    { pageFrom: 1, pageTo: 2, date: iso },
    context("staff"),
  )) as { processed: number | null };
  expect(terminal.processed).toBe(0);
  await wakeOwnedBoardGames(null, { date: iso }, context("staff"));
  // g1 is in the new batch; g2 is not and is hidden as before.
  expect(activeIds()).toEqual(["g1"]);

  const afterFirstWake = gameCount();
  await wakeOwnedBoardGames(null, { date: iso }, context("staff"));
  await wakeOwnedBoardGames(
    null,
    { date: new Date(date + 60000).toISOString() },
    context("staff"),
  );
  expect(activeIds()).toEqual(["g1"]);
  expect(gameCount()).toBe(afterFirstWake);

  await expect(
    syncOwnedBoardGames(
      null,
      { pageFrom: 1, pageTo: 1, date: iso },
      context("staff"),
    ),
  ).rejects.toThrow("pageTo");
});

it("rejects an invalid gstone id before staging any row", async () => {
  const countRows = () =>
    (
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM board_games_table")
        .get() as { n: number }
    ).n;
  const before = countRows();
  stubGameFetch({ 0: gamePayload(0, "Broken Game") });
  await expect(
    syncOwnedBoardGames(
      null,
      { pageFrom: 0, pageTo: 1, date: new Date().toISOString() },
      context("staff"),
    ),
  ).rejects.toThrow("gstone id");
  expect(countRows()).toBe(before);
});

it("rejects mixed positive stock statuses instead of promoting availability", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    UPDATE store_inventory SET quantity=2, status='available' WHERE id='inv1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-damaged','Old damaged','Old damaged EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-damaged','s1','old-damaged',4,'damaged');
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });

  await expect(runSync(Date.now())).rejects.toThrow("门店库存状态冲突");

  const inventory = fixture.sqlite
    .prepare(
      "SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1' ORDER BY board_game_id",
    )
    .all() as Array<{
    board_game_id: string;
    quantity: number;
    status: string;
  }>;
  expect(inventory).toEqual([
    { board_game_id: "g1", quantity: 2, status: "available" },
    { board_game_id: "old-damaged", quantity: 4, status: "damaged" },
  ]);
  expect(
    fixture.sqlite
      .prepare("SELECT removeDate FROM board_games_table WHERE id='g1'")
      .get(),
  ).toEqual({ removeDate: 0 });
  expect(await listGamesWithStore()).toEqual([
    expect.objectContaining({ id: "g1", stock: 2 }),
  ]);
});

it("merges zero available with unavailable stock without promoting availability", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    UPDATE store_inventory SET quantity=0, status='available' WHERE id='inv1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-unavail','Old unavailable','Old unavailable EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-unavail','s1','old-unavail',4,'unavailable');
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  await runSync(Date.now());

  expect(
    fixture.sqlite
      .prepare(
        "SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1' AND board_game_id='g1'",
      )
      .get(),
  ).toEqual({ board_game_id: "g1", quantity: 4, status: "unavailable" });
  expect(await listGamesWithStore()).toEqual([]);
});

it("merges into the live inventory quantity when the target is edited during the batch", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-645','Old 645','Old 645 EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old-645','s1','old-645',4,'available');
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let injected = false;
  d1.batch = async (statements) => {
    if (!injected) {
      injected = true;
      fixture.sqlite
        .prepare("UPDATE store_inventory SET quantity=99 WHERE id='inv1'")
        .run();
    }
    return originalBatch(statements);
  };
  await runSync(Date.now());
  d1.batch = originalBatch;

  expect(
    fixture.sqlite
      .prepare(
        "SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1'",
      )
      .all(),
  ).toEqual([
    { board_game_id: "g1", quantity: 103, status: "available" },
  ]);
});

it("recreates the canonical inventory row when the target is deleted during the batch", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-645','Old 645','Old 645 EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old-645','s1','old-645',4,'available');
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let injected = false;
  d1.batch = async (statements) => {
    if (!injected) {
      injected = true;
      fixture.sqlite
        .prepare("DELETE FROM store_inventory WHERE id='inv1'")
        .run();
    }
    return originalBatch(statements);
  };
  await runSync(Date.now());
  d1.batch = originalBatch;

  expect(
    fixture.sqlite
      .prepare(
        "SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1'",
      )
      .all(),
  ).toEqual([
    { board_game_id: "g1", quantity: 4, status: "available" },
  ]);
});

it("rejects a complete batch that contains only NULL-gstone staged rows", async () => {
  const date = Date.now();
  fixture.sqlite
    .prepare(
      `INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,removeDate)
       VALUES ('null-1','Null 1','N1',NULL,?),('null-2','Null 2','N2',NULL,?)`,
    )
    .run(-date, -date);
  fixture.sqlite
    .prepare(
      `INSERT INTO board_game_sync_batches(date,status,next_page,total_fetched,created_at,updated_at)
       VALUES (?,'complete',1,2,?,?)`,
    )
    .run(date, date, date);
  await expect(
    wakeOwnedBoardGames(
      null,
      { date: new Date(date).toISOString() },
      context("staff"),
    ),
  ).rejects.toThrow("暂存数据不完整");

  const activeIds = fixture.sqlite
    .prepare("SELECT id FROM board_games_table WHERE removeDate=0 ORDER BY id")
    .all() as Array<{ id: string }>;
  expect(activeIds.map((row) => row.id)).toEqual(["g1", "g2"]);
});

it("keeps a large batch with historical duplicates correct", async () => {
  const count = 300;
  const activeValues = Array.from(
    { length: count },
    (_, i) =>
      `('bulk-${i}','Old ${i}','Old ${i} EN',${1000 + i},'[2,3,4]','[3]',0)`,
  ).join(",");
  const historyValues = Array.from(
    { length: count },
    (_, i) =>
      `('bulk-old-${i}','Hist ${i}','Hist ${i} EN',${1000 + i},'[2,3,4]','[3]',1700000000000)`,
  ).join(",");
  fixture.sqlite.exec(
    `INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate) VALUES ${activeValues},${historyValues};`,
  );
  stubGameFetchList(
    Array.from({ length: count }, (_, i) =>
      gamePayload(1000 + i, `New ${i}`),
    ),
  );
  const iso = new Date().toISOString();
  const result = (await syncOwnedBoardGames(
    null,
    { pageFrom: 0, pageTo: 1, date: iso },
    context("staff"),
  )) as { processed: number | null };
  expect(result.processed).toBe(count);
  await syncOwnedBoardGames(
    null,
    { pageFrom: 1, pageTo: 2, date: iso },
    context("staff"),
  );
  await wakeOwnedBoardGames(null, { date: iso }, context("staff"));

  const rows = fixture.sqlite
    .prepare(
      "SELECT id, sch_name FROM board_games_table WHERE gstone_id BETWEEN 1000 AND 1299 AND removeDate=0",
    )
    .all() as Array<{ id: string; sch_name: string }>;
  expect(rows).toHaveLength(count);
  expect(
    rows.every(
      (row) => row.id.startsWith("bulk-") && row.sch_name.startsWith("New "),
    ),
  ).toBe(true);
});

it("does not hide the library when a fetch chunk fails mid-batch", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
      if (body.page === 0)
        return {
          ok: true,
          json: async () => ({
            data: { game_list: [gamePayload(645, "Updated Game")] },
          }),
        } as unknown as Response;
      throw new Error("upstream failed");
    }),
  );
  const iso = new Date().toISOString();
  await expect(
    syncOwnedBoardGames(
      null,
      { pageFrom: 0, pageTo: 2, date: iso },
      context("staff"),
    ),
  ).rejects.toThrow("upstream failed");

  const activeIds = () =>
    (
      fixture.sqlite
        .prepare(
          "SELECT id FROM board_games_table WHERE removeDate=0 ORDER BY id",
        )
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
  expect(activeIds()).toEqual(["g1", "g2"]);
  await expect(
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
  ).rejects.toThrow("尚未完成");
  expect(activeIds()).toEqual(["g1", "g2"]);
});

it("rolls back the whole wake batch when one statement fails", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-645','Old 645','Old 645 EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old-645','s1','old-645',4,'available');
    CREATE TRIGGER fail_sync_batch BEFORE UPDATE OF removeDate ON board_games_table
      WHEN OLD.removeDate = 0 AND NEW.removeDate = -1
      BEGIN SELECT RAISE(ABORT, 'forced sync failure'); END;
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  await expect(runSync(Date.now())).rejects.toThrow("forced sync failure");

  expect(
    fixture.sqlite
      .prepare("SELECT id, sch_name, removeDate FROM board_games_table WHERE id='g1'")
      .get(),
  ).toEqual({ id: "g1", sch_name: "Test Game", removeDate: 0 });
  expect(
    fixture.sqlite
      .prepare("SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1' ORDER BY board_game_id")
      .all(),
  ).toEqual([
    { board_game_id: "g1", quantity: 2, status: "available" },
    { board_game_id: "old-645", quantity: 4, status: "available" },
  ]);
});

it("moves a concurrently transferred inventory row using its live store", async () => {
  fixture.sqlite.exec(`
    INSERT INTO stores(id,code,name,is_active,inventory_mode) VALUES ('s2','s2','Store Two',1,'managed');
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-645','Old 645','Old 645 EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old-645','s1','old-645',4,'available');
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let injected = false;
  d1.batch = async (statements) => {
    if (!injected) {
      injected = true;
      fixture.sqlite
        .prepare("UPDATE store_inventory SET store_id='s2' WHERE id='inv-old-645'")
        .run();
    }
    return originalBatch(statements);
  };
  await runSync(Date.now());
  d1.batch = originalBatch;

  expect(
    fixture.sqlite
      .prepare(
        "SELECT store_id, board_game_id, quantity, status FROM store_inventory ORDER BY store_id, board_game_id",
      )
      .all(),
  ).toEqual([
    { store_id: "s1", board_game_id: "g1", quantity: 2, status: "available" },
    { store_id: "s2", board_game_id: "g1", quantity: 4, status: "available" },
  ]);
});

async function completeBatch(date: string) {
  await syncOwnedBoardGames(
    null,
    { pageFrom: 0, pageTo: 1, date },
    context("staff"),
  );
  await syncOwnedBoardGames(
    null,
    { pageFrom: 1, pageTo: 2, date },
    context("staff"),
  );
}

it("ignores staged-looking historical rows when no complete batch exists", async () => {
  fixture.sqlite.exec(
    "UPDATE board_games_table SET gstone_id=645 WHERE id='g1'",
  );
  const date = Date.now();
  fixture.sqlite
    .prepare("UPDATE board_games_table SET removeDate=? WHERE id='g2'")
    .run(date);
  await wakeOwnedBoardGames(
    null,
    { date: new Date(date).toISOString() },
    context("staff"),
  );
  const activeIds = fixture.sqlite
    .prepare("SELECT id FROM board_games_table WHERE removeDate=0 ORDER BY id")
    .all() as Array<{ id: string }>;
  expect(activeIds.map((row) => row.id)).toEqual(["g1"]);
  expect(
    fixture.sqlite
      .prepare("SELECT removeDate FROM board_games_table WHERE id='g2'")
      .get(),
  ).toEqual({ removeDate: date });
});

it("lets only one of two concurrent wake calls consume a complete batch", async () => {
  fixture.sqlite.exec(
    "UPDATE board_games_table SET gstone_id=645 WHERE id='g1'",
  );
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const iso = new Date().toISOString();
  await completeBatch(iso);

  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let waiting = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let chain: Promise<unknown> = Promise.resolve();
  d1.batch = async (statements) => {
    waiting += 1;
    if (waiting === 2) release();
    await gate;
    const next = chain.then(() => originalBatch(statements));
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const results = (await Promise.all([
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
  ])) as Array<{ processed: number | null }>;
  d1.batch = originalBatch;

  const activeIds = fixture.sqlite
    .prepare("SELECT id FROM board_games_table WHERE removeDate=0 ORDER BY id")
    .all() as Array<{ id: string }>;
  expect(activeIds.map((row) => row.id)).toEqual(["g1"]);
  expect(
    results.filter((result) => (result.processed ?? 0) > 0),
  ).toHaveLength(1);
  expect(
    fixture.sqlite
      .prepare("SELECT status FROM board_game_sync_batches WHERE date=?")
      .get(Date.parse(iso)),
  ).toEqual({ status: "consumed" });
});

it("rolls back when a concurrent writer turns the historical stock damaged", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-645','Old 645','Old 645 EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old-645','s1','old-645',4,'available');
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const iso = new Date().toISOString();
  await completeBatch(iso);
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let injected = false;
  d1.batch = async (statements) => {
    if (!injected) {
      injected = true;
      fixture.sqlite
        .prepare(
          "UPDATE store_inventory SET status='damaged' WHERE id='inv-old-645'",
        )
        .run();
    }
    return originalBatch(statements);
  };
  await expect(
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
  ).rejects.toThrow("门店库存状态冲突或状态异常");
  d1.batch = originalBatch;

  expect(
    fixture.sqlite
      .prepare(
        "SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1' ORDER BY board_game_id",
      )
      .all(),
  ).toEqual([
    { board_game_id: "g1", quantity: 2, status: "available" },
    { board_game_id: "old-645", quantity: 4, status: "damaged" },
  ]);
  expect(
    fixture.sqlite
      .prepare("SELECT removeDate FROM board_games_table WHERE id='g1'")
      .get(),
  ).toEqual({ removeDate: 0 });
  expect(
    fixture.sqlite
      .prepare("SELECT status FROM board_game_sync_batches WHERE date=?")
      .get(Date.parse(iso)),
  ).toEqual({ status: "complete" });
});

it("migrates inventory added to an old hidden id after the pre-read", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-645','Old 645','Old 645 EN',645,'[2,3,4]','[3]',1700000000000);
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const iso = new Date().toISOString();
  await completeBatch(iso);
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let injected = false;
  d1.batch = async (statements) => {
    if (!injected) {
      injected = true;
      fixture.sqlite
        .prepare(
          "INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status) VALUES ('inv-late','s1','old-645',4,'available')",
        )
        .run();
    }
    return originalBatch(statements);
  };
  await wakeOwnedBoardGames(null, { date: iso }, context("staff"));
  d1.batch = originalBatch;

  expect(
    fixture.sqlite
      .prepare(
        "SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1'",
      )
      .all(),
  ).toEqual([
    { board_game_id: "g1", quantity: 6, status: "available" },
  ]);
});

it("rolls back and keeps rows when a positive inventory status is NULL", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate)
      VALUES ('old-645','Old 645','Old 645 EN',645,'[2,3,4]','[3]',1700000000000);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-old-645','s1','old-645',4,NULL);
  `);
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const iso = new Date().toISOString();
  await completeBatch(iso);
  await expect(
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
  ).rejects.toThrow("门店库存状态冲突或状态异常");

  expect(
    fixture.sqlite
      .prepare(
        "SELECT board_game_id, quantity, status FROM store_inventory WHERE store_id='s1' ORDER BY board_game_id",
      )
      .all(),
  ).toEqual([
    { board_game_id: "g1", quantity: 2, status: "available" },
    { board_game_id: "old-645", quantity: 4, status: null },
  ]);
});

it("rejects a non-OK upstream response without staging rows", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ data: { game_list: [] } }),
    })),
  );
  const iso = new Date().toISOString();
  await expect(
    syncOwnedBoardGames(
      null,
      { pageFrom: 0, pageTo: 1, date: iso },
      context("staff"),
    ),
  ).rejects.toThrow("HTTP 503");
  expect(
    fixture.sqlite
      .prepare(
        "SELECT count(*) AS n FROM board_games_table WHERE removeDate=?",
      )
      .get(-Date.parse(iso)),
  ).toEqual({ n: 0 });
  await expect(
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
  ).rejects.toThrow("尚未完成");
});

it("rejects an older complete batch after a newer batch consumed the library", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    UPDATE board_games_table SET gstone_id=646 WHERE id='g2';
  `);
  const oldDate = Date.now() - 90 * 86400000;
  const oldIso = new Date(oldDate).toISOString();
  stubGameFetch({ 0: gamePayload(645, "Old Batch Game") });
  await completeBatch(oldIso);
  const oldStaged = fixture.sqlite
    .prepare(
      "SELECT id FROM board_games_table WHERE gstone_id=645 AND removeDate=?",
    )
    .get(-oldDate) as { id: string } | undefined;
  expect(oldStaged?.id).toBeTruthy();

  stubGameFetch({ 0: gamePayload(646, "New Batch Game") });
  const newIso = new Date().toISOString();
  await completeBatch(newIso);
  await wakeOwnedBoardGames(null, { date: newIso }, context("staff"));
  expect(
    (
      fixture.sqlite
        .prepare(
          "SELECT id, sch_name FROM board_games_table WHERE removeDate=0",
        )
        .all() as Array<{ id: string; sch_name: string }>
    ).map((row) => ({ ...row })),
  ).toEqual([{ id: "g2", sch_name: "New Batch Game" }]);
  // The newer batch cleanup must not delete the older complete batch's staged rows.
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM board_games_table WHERE removeDate=?")
      .get(-oldDate),
  ).toEqual({ n: 1 });

  await expect(
    wakeOwnedBoardGames(null, { date: oldIso }, context("staff")),
  ).rejects.toThrow("过期或暂存数据不完整");
  expect(
    (
      fixture.sqlite
        .prepare(
          "SELECT id, sch_name FROM board_games_table WHERE removeDate=0",
        )
        .all() as Array<{ id: string; sch_name: string }>
    ).map((row) => ({ ...row })),
  ).toEqual([{ id: "g2", sch_name: "New Batch Game" }]);
});

it("rejects a page range where data appears after an empty page", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
      const list =
        body.page === 0
          ? [gamePayload(646, "First Game")]
          : body.page === 2
            ? [gamePayload(647, "After Gap")]
            : [];
      return {
        ok: true,
        json: async () => ({ data: { game_list: list } }),
      } as unknown as Response;
    }),
  );
  const iso = new Date().toISOString();
  await expect(
    syncOwnedBoardGames(
      null,
      { pageFrom: 0, pageTo: 4, date: iso },
      context("staff"),
    ),
  ).rejects.toThrow("空页之后");
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM board_games_table WHERE removeDate=?")
      .get(-Date.parse(iso)),
  ).toEqual({ n: 0 });
  const activeIds = fixture.sqlite
    .prepare("SELECT id FROM board_games_table WHERE removeDate=0 ORDER BY id")
    .all() as Array<{ id: string }>;
  expect(activeIds.map((row) => row.id)).toEqual(["g1", "g2"]);
  await expect(
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
  ).rejects.toThrow("尚未完成或已失效");
});

it("completes a batch in the same chunk that contains the terminal empty page", async () => {
  fixture.sqlite.exec(
    "UPDATE board_games_table SET gstone_id=645 WHERE id='g1'",
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
      const list = body.page === 0 ? [gamePayload(645, "Updated Game")] : [];
      return {
        ok: true,
        json: async () => ({ data: { game_list: list } }),
      } as unknown as Response;
    }),
  );
  const iso = new Date().toISOString();
  const result = (await syncOwnedBoardGames(
    null,
    { pageFrom: 0, pageTo: 4, date: iso },
    context("staff"),
  )) as { processed: number | null; message: string | null };
  expect(result).toMatchObject({ processed: 1, message: "complete" });
  await wakeOwnedBoardGames(null, { date: iso }, context("staff"));
  expect(
    fixture.sqlite
      .prepare("SELECT id, sch_name FROM board_games_table WHERE removeDate=0")
      .all(),
  ).toEqual([{ id: "g1", sch_name: "Updated Game" }]);
});

it("does not let two concurrent same-page requests pollute the staged batch", async () => {
  fixture.sqlite.exec(
    "UPDATE board_games_table SET gstone_id=645 WHERE id='g1'",
  );
  stubGameFetch({ 0: gamePayload(645, "Updated Game") });
  const iso = new Date().toISOString();
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let waiting = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let chain: Promise<unknown> = Promise.resolve();
  d1.batch = async (statements) => {
    waiting += 1;
    if (waiting === 2) release();
    await gate;
    const next = chain.then(() => originalBatch(statements));
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const results = await Promise.allSettled([
    syncOwnedBoardGames(
      null,
      { pageFrom: 0, pageTo: 1, date: iso },
      context("staff"),
    ),
    syncOwnedBoardGames(
      null,
      { pageFrom: 0, pageTo: 1, date: iso },
      context("staff"),
    ),
  ]);
  d1.batch = originalBatch;
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
    1,
  );
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(
    1,
  );
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM board_games_table WHERE removeDate=?")
      .get(-Date.parse(iso)),
  ).toEqual({ n: 1 });
  expect(
    fixture.sqlite
      .prepare("SELECT total_fetched FROM board_game_sync_batches WHERE date=?")
      .get(Date.parse(iso)),
  ).toEqual({ total_fetched: 1 });

  await syncOwnedBoardGames(
    null,
    { pageFrom: 1, pageTo: 2, date: iso },
    context("staff"),
  );
  await wakeOwnedBoardGames(null, { date: iso }, context("staff"));
  expect(
    fixture.sqlite
      .prepare("SELECT id, sch_name FROM board_games_table WHERE removeDate=0")
      .all(),
  ).toEqual([{ id: "g1", sch_name: "Updated Game" }]);
});

it.each([300, 600, 1200, 2400])(
  "runs a %i-game batch with history, inventory and actives using the sync indexes",
  async (count) => {
  const activeValues = Array.from(
    { length: count },
    (_, i) =>
      `('perf-${i}','Old ${i}','Old ${i} EN',${4000 + i},'[2,3,4]','[3]',0)`,
  ).join(",");
  const historyValues = Array.from(
    { length: count },
    (_, i) =>
      `('perf-old-${i}','Hist ${i}','Hist ${i} EN',${4000 + i},'[2,3,4]','[3]',1700000000000)`,
  ).join(",");
  const activeRows = Array.from(
    { length: count },
    (_, i) =>
      `('perf-active-${i}','alice','Perf ${i}','perf-old-${i}','s1','board','2026-12-31','19:30',4)`,
  ).join(",");
  const inventoryRows = Array.from(
    { length: 100 },
    (_, i) =>
      `('perf-inv-${i}','s1','perf-old-${i}',2,'available',NULL,1)`,
  ).join(",");
  fixture.sqlite.exec(
    `INSERT INTO board_games_table(id,sch_name,eng_name,gstone_id,player_num,best_player_num,removeDate) VALUES ${activeValues},${historyValues};`,
  );
  fixture.sqlite.exec(
    `INSERT INTO actives(id,creator_id,title,board_game_id,store_id,game_kind,date,time,max_players) VALUES ${activeRows};`,
  );
  fixture.sqlite.exec(
    `INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status,notes,created_at) VALUES ${inventoryRows};`,
  );
  stubGameFetchList(
    Array.from({ length: count }, (_, i) =>
      gamePayload(4000 + i, `New ${i}`),
    ),
  );
  const iso = new Date().toISOString();
  const syncStarted = performance.now();
  await syncOwnedBoardGames(
    null,
    { pageFrom: 0, pageTo: 1, date: iso },
    context("staff"),
  );
  await syncOwnedBoardGames(
    null,
    { pageFrom: 1, pageTo: 2, date: iso },
    context("staff"),
  );
  const syncMs = Math.round(performance.now() - syncStarted);
    const preparedSql: string[] = [];
    const d1 = fixture.d1 as unknown as {
      prepare: (query: string) => unknown;
    };
    const originalPrepare = d1.prepare.bind(d1);
    d1.prepare = (query) => {
      preparedSql.push(query);
      return originalPrepare(query);
    };
    const wakeStarted = performance.now();
    await wakeOwnedBoardGames(null, { date: iso }, context("staff"));
    const wakeMs = Math.round(performance.now() - wakeStarted);
    d1.prepare = originalPrepare;
    console.log(
      "board-game sync perf",
      JSON.stringify({ count, syncMs, wakeMs }),
    );

  const activeRowsAfter = fixture.sqlite
    .prepare(
      "SELECT count(*) AS n FROM board_games_table WHERE gstone_id BETWEEN 4000 AND ? AND removeDate=0",
    )
    .get(4000 + count - 1) as { n: number };
  expect(activeRowsAfter.n).toBe(count);
  expect(
    fixture.sqlite
      .prepare(
        "SELECT quantity, status FROM store_inventory WHERE store_id='s1' AND board_game_id='perf-0'",
      )
      .get(),
  ).toEqual({ quantity: 2, status: "available" });
  expect(
    fixture.sqlite
      .prepare(
        "SELECT count(*) AS n FROM actives WHERE board_game_id LIKE 'perf-old-%'",
      )
      .get(),
  ).toEqual({ n: 0 });

    const activesSql = preparedSql.find((sql) =>
      sql.includes("UPDATE actives"),
    );
    expect(activesSql).toBeTruthy();
    const placeholderCount = (activesSql?.match(/\?/g) ?? []).length;
    const plan = fixture.sqlite
      .prepare(`EXPLAIN QUERY PLAN ${activesSql}`)
      .all(
        ...Array.from({ length: placeholderCount }, () => 1),
      ) as Array<{ detail?: string }>;
    const details = plan.map((row) => row.detail ?? "").join("\n");
    expect(details).toContain("idx_board_games_sync");
    expect(details).toContain("idx_actives_board_game_id");
  },
);

it.each([20, 40, 80])(
  "rejects a cross-chunk empty page before page %i and marks the batch failed",
  async (boundary) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
        const page = body.page ?? 0;
        const list =
          page === boundary
            ? [gamePayload(7000 + page, `After ${page}`)]
            : page < boundary - 1
              ? [gamePayload(7000 + page, `Game ${page}`)]
              : [];
        return {
          ok: true,
          json: async () => ({ data: { game_list: list } }),
        } as unknown as Response;
      }),
    );
    const iso = new Date().toISOString();
    let error: unknown;
    for (let pageFrom = 0; pageFrom < boundary; pageFrom += 20) {
      try {
        await syncOwnedBoardGames(
          null,
          { pageFrom, pageTo: pageFrom + 20, date: iso },
          context("staff"),
        );
      } catch (caught) {
        error = caught;
        break;
      }
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("空页之后");
    expect(
      fixture.sqlite
        .prepare("SELECT status FROM board_game_sync_batches WHERE date=?")
        .get(Date.parse(iso)),
    ).toEqual({ status: "failed" });
    const activeIds = () =>
      (
        fixture.sqlite
          .prepare(
            "SELECT id FROM board_games_table WHERE removeDate=0 ORDER BY id",
          )
          .all() as Array<{ id: string }>
      ).map((row) => row.id);
    expect(activeIds()).toEqual(["g1", "g2"]);
    await expect(
      wakeOwnedBoardGames(null, { date: iso }, context("staff")),
    ).rejects.toThrow("尚未完成或已失效");
    await expect(
      syncOwnedBoardGames(
        null,
        {
          pageFrom: Math.max(0, boundary - 20),
          pageTo: Math.max(0, boundary - 20) + 1,
          date: iso,
        },
        context("staff"),
      ),
    ).rejects.toThrow("已完成或已失效");
    expect(activeIds()).toEqual(["g1", "g2"]);
  },
);

it.each([80, 81, 99])(
  "completes a server batch with %i non-empty pages",
  async (nonEmptyPages) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
        const page = body.page ?? 0;
        const list =
          page < nonEmptyPages
            ? [gamePayload(8000 + page, `Game ${page}`)]
            : [];
        return {
          ok: true,
          json: async () => ({ data: { game_list: list } }),
        } as unknown as Response;
      }),
    );
    const iso = new Date().toISOString();
    let lastMessage: string | null = null;
    for (let pageFrom = 0; pageFrom < 100; pageFrom += 20) {
      const result = (await syncOwnedBoardGames(
        null,
        { pageFrom, pageTo: pageFrom + 20, date: iso },
        context("staff"),
      )) as { success: boolean; message: string | null };
      expect(result.success).toBe(true);
      lastMessage = result.message;
      if (result.message === "complete") break;
    }
    expect(lastMessage).toBe("complete");
    await wakeOwnedBoardGames(null, { date: iso }, context("staff"));
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM board_games_table WHERE removeDate=0")
        .get(),
    ).toEqual({ n: nonEmptyPages });
  },
);

it("rejects a 100-page all-non-empty batch and server pages above the cap", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
      const page = body.page ?? 0;
      return {
        ok: true,
        json: async () => ({
          data: {
            game_list:
              page < 100 ? [gamePayload(9000 + page, `Game ${page}`)] : [],
          },
        }),
      } as unknown as Response;
    }),
  );
  const iso = new Date().toISOString();
  let lastMessage: string | null = null;
  for (let pageFrom = 0; pageFrom < 100; pageFrom += 20) {
    const result = (await syncOwnedBoardGames(
      null,
      { pageFrom, pageTo: pageFrom + 20, date: iso },
      context("staff"),
    )) as { message: string | null };
    lastMessage = result.message;
  }
  expect(lastMessage).toBe("staging");
  await expect(
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
  ).rejects.toThrow("尚未完成或已失效");
  await expect(
    syncOwnedBoardGames(
      null,
      { pageFrom: 100, pageTo: 101, date: iso },
      context("staff"),
    ),
  ).rejects.toThrow("最多同步 100 页");
  await expect(
    syncOwnedBoardGames(
      null,
      { pageFrom: 0, pageTo: 21, date: iso },
      context("staff"),
    ),
  ).rejects.toThrow("每次最多同步 20 页");
});

it("reports a failed empty first chunk as unsuccessful", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: { game_list: [] } }),
    })),
  );
  const iso = new Date().toISOString();
  const result = (await syncOwnedBoardGames(
    null,
    { pageFrom: 0, pageTo: 20, date: iso },
    context("staff"),
  )) as { success: boolean; message: string | null };
  expect(result).toMatchObject({
    success: false,
    message: "未获取到桌游数据，已保留现有桌游库",
  });
  expect(
    fixture.sqlite
      .prepare("SELECT status FROM board_game_sync_batches WHERE date=?")
      .get(Date.parse(iso)),
  ).toEqual({ status: "failed" });
  await expect(
    wakeOwnedBoardGames(null, { date: iso }, context("staff")),
  ).rejects.toThrow("尚未完成或已失效");
});

it.each([
  null,
  0,
  -1,
  1.5,
  "bad",
  9007199254740992,
] as Array<string | number | null>)(
  "rejects staged rows whose gstone_id is %s during wake",
  async (badId) => {
    fixture.sqlite.exec(
      "UPDATE board_games_table SET gstone_id=645 WHERE id='g1'",
    );
    stubGameFetch({ 0: gamePayload(645, "Updated Game") });
    const iso = new Date().toISOString();
    await completeBatch(iso);
    fixture.sqlite
      .prepare(
        "UPDATE board_games_table SET gstone_id=? WHERE removeDate=?",
      )
      .run(badId, -Date.parse(iso));
    await expect(
      wakeOwnedBoardGames(null, { date: iso }, context("staff")),
    ).rejects.toThrow("过期或暂存数据不完整");
    const activeIds = fixture.sqlite
      .prepare("SELECT id FROM board_games_table WHERE removeDate=0 ORDER BY id")
      .all() as Array<{ id: string }>;
    expect(activeIds.map((row) => row.id)).toEqual(["g1", "g2"]);
  },
);

it("keeps future batch timestamps separate from hidden-row timestamps", async () => {
  fixture.sqlite.exec(`
    UPDATE board_games_table SET gstone_id=645 WHERE id='g1';
    UPDATE board_games_table SET gstone_id=646 WHERE id='g2';
  `);
  const futureA = Date.now() + 200000;
  const isoA = new Date(futureA).toISOString();
  stubGameFetch({ 0: gamePayload(645, "Batch A Game") });
  await completeBatch(isoA);

  const futureB = futureA + 1;
  const isoB = new Date(futureB).toISOString();
  stubGameFetch({ 0: gamePayload(646, "Batch B Game") });
  // B is staged but not complete yet when A wakes.
  await syncOwnedBoardGames(
    null,
    { pageFrom: 0, pageTo: 1, date: isoB },
    context("staff"),
  );
  await wakeOwnedBoardGames(null, { date: isoA }, context("staff"));
  await syncOwnedBoardGames(
    null,
    { pageFrom: 1, pageTo: 2, date: isoB },
    context("staff"),
  );
  await wakeOwnedBoardGames(null, { date: isoB }, context("staff"));

  expect(
    (
      fixture.sqlite
        .prepare(
          "SELECT sch_name FROM board_games_table WHERE removeDate=0 ORDER BY sch_name",
        )
        .all() as Array<{ sch_name: string }>
    ).map((row) => row.sch_name),
  ).toEqual(["Batch B Game"]);
});

it("rejects invalid or out-of-range sync dates", async () => {
  await expect(
    syncOwnedBoardGames(
      null,
      { pageFrom: 0, pageTo: 1, date: "8640000000000001" },
      context("staff"),
    ),
  ).rejects.toThrow("日期格式无效");
  await expect(
    wakeOwnedBoardGames(
      null,
      { date: "8640000000000001" },
      context("staff"),
    ),
  ).rejects.toThrow("日期格式无效");
});
