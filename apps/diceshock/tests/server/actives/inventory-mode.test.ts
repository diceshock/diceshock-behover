import { afterEach, beforeEach, expect, it } from "vitest";
import type { GQLContext } from "@/server/graphql/context";
import { activesResolvers } from "@/server/graphql/resolvers/actives";
import { inventoryResolvers } from "@/server/graphql/resolvers/inventory";
import { usersResolvers } from "@/server/graphql/resolvers/users";
import { createActiveDatabase } from "./database";

let fixture: ReturnType<typeof createActiveDatabase>;
beforeEach(() => {
  fixture = createActiveDatabase();
});
afterEach(() => fixture.sqlite.close());

type Resolver = (
  source: unknown,
  args: unknown,
  ctx: GQLContext,
) => Promise<unknown>;
type CtxOptions = { userId?: string; role?: string };

function context({ userId = "alice", role = "customer" }: CtxOptions = {}) {
  return {
    db: fixture.db,
    role,
    userId,
    preferredStoreId: null,
    env: { DB: fixture.d1, AUTH_URL: "http://127.0.0.1:5173" },
  } as unknown as GQLContext;
}

function staffContext() {
  return context({ userId: "staff", role: "staff" });
}

const create = activesResolvers.Mutation.createActive as unknown as Resolver;
const update = activesResolvers.Mutation.updateActive as unknown as Resolver;
const ownedBoardGames = usersResolvers.Query
  .ownedBoardGames as unknown as Resolver;
const upsertInventory = inventoryResolvers.Mutation
  .upsertStoreInventory as unknown as Resolver;
const removeInventory = inventoryResolvers.Mutation
  .removeStoreInventory as unknown as Resolver;
const setInventoryMode = inventoryResolvers.Mutation
  .setStoreInventoryMode as unknown as Resolver;
const storeInventory = inventoryResolvers.Query
  .storeInventory as unknown as Resolver;

const DAY = 86400000;
function future(days: number): string {
  return new Date(Date.now() + 8 * 3600000 + days * DAY)
    .toISOString()
    .slice(0, 10);
}

function boardInput(overrides: Record<string, unknown> = {}) {
  return {
    title: "库存模式测试",
    date: future(7),
    time: "19:30",
    maxPlayers: 4,
    ...overrides,
  };
}

function addStore(id: string, mode: "shared" | "managed" = "shared") {
  fixture.sqlite
    .prepare(
      "INSERT INTO stores(id,code,name,is_active,inventory_mode) VALUES (?,?,?,1,?)",
    )
    .run(id, id, `Store ${id}`, mode);
}

async function inventoryIds(storeId: string): Promise<string[]> {
  const rows = (await storeInventory(
    null,
    { storeId },
    staffContext(),
  )) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

async function addInventory(storeId: string, boardGameId: string) {
  return (await upsertInventory(
    null,
    {
      input: {
        storeId,
        boardGameId,
        quantity: 1,
        status: "available",
      },
    },
    staffContext(),
  )) as { id: string };
}

async function storeMode(storeId: string): Promise<string> {
  const row = fixture.sqlite
    .prepare("SELECT inventory_mode FROM stores WHERE id=?")
    .get(storeId) as { inventory_mode: string };
  return row.inventory_mode;
}

async function listGameIds(storeId: string): Promise<string[]> {
  const games = (await ownedBoardGames(
    null,
    { input: { storeId, pagination: { offset: 0, limit: 20 } } },
    context(),
  )) as Array<{ id: string }>;
  return games.map((game) => game.id).sort();
}

it("deleting the last inventory row keeps a managed store empty until shared mode is chosen explicitly", async () => {
  addStore("s2");
  await addInventory("s2", "g1");
  expect(await storeMode("s2")).toBe("managed");
  const ids = await inventoryIds("s2");
  expect(ids).toHaveLength(1);
  await removeInventory(null, { id: ids[0] }, staffContext());

  expect(await storeMode("s2")).toBe("managed");
  expect(await listGameIds("s2")).toEqual([]);
  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "managed and empty",
          storeId: "s2",
          boardGameId: "g2",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("没有这款桌游的库存");
  const draft = (await create(
    null,
    { input: boardInput({ title: "empty stock edit", storeId: "s2" }) },
    context(),
  )) as { id: string };
  await expect(
    update(
      null,
      { input: { id: draft.id, boardGameId: "g2" } },
      context(),
    ),
  ).rejects.toThrow("没有这款桌游的库存");

  await setInventoryMode(
    null,
    { storeId: "s2", mode: "shared" },
    staffContext(),
  );
  expect(await storeMode("s2")).toBe("shared");
  expect(await listGameIds("s2")).toEqual(["g1", "g2"]);
  const active = (await create(
    null,
    {
      input: boardInput({
        title: "shared again",
        storeId: "s2",
        boardGameId: "g2",
      }),
    },
    context(),
  )) as { id: string };
  expect(active.id).toBeTruthy();
});

it("a managed store whose inventory is entirely unavailable returns no games and rejects board-game actives", async () => {
  addStore("s2");
  await upsertInventory(
    null,
    {
      input: {
        storeId: "s2",
        boardGameId: "g1",
        quantity: 2,
        status: "unavailable",
      },
    },
    staffContext(),
  );
  expect(await storeMode("s2")).toBe("managed");
  expect(await listGameIds("s2")).toEqual([]);
  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "unavailable stock",
          storeId: "s2",
          boardGameId: "g1",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("没有这款桌游的库存");
});

it("moving the last inventory row to another store leaves the source managed and empty", async () => {
  addStore("s2");
  const moved = await addInventory("s2", "g1");
  expect(await storeMode("s2")).toBe("managed");
  const s1InventoryIds = await inventoryIds("s1");
  expect(s1InventoryIds).toHaveLength(1);
  await removeInventory(null, { id: s1InventoryIds[0] }, staffContext());

  expect(await storeMode("s1")).toBe("managed");
  expect(await listGameIds("s1")).toEqual([]);
  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "sold out source",
          storeId: "s1",
          boardGameId: "g1",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("没有这款桌游的库存");
  expect(await storeMode("s2")).toBe("managed");
  expect(await listGameIds("s2")).toEqual(["g1"]);
  expect(moved.id).toBeTruthy();
});

it("cannot switch a managed store back to shared while it still has inventory rows", async () => {
  addStore("s2");
  await addInventory("s2", "g1");
  await expect(
    setInventoryMode(
      null,
      { storeId: "s2", mode: "shared" },
      staffContext(),
    ),
  ).rejects.toThrow("请先清空该门店的库存记录");
  expect(await storeMode("s2")).toBe("managed");
});

it("removed shared-library board games cannot create or edit an active", async () => {
  addStore("s2");
  fixture.sqlite.exec(
    "UPDATE board_games_table SET removeDate=1700000000000 WHERE id='g2'",
  );
  expect(await listGameIds("s2")).toEqual(["g1"]);
  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "removed game",
          storeId: "s2",
          boardGameId: "g2",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("这款桌游已下架");
  const active = (await create(
    null,
    { input: boardInput({ title: "normal game", storeId: "s2" }) },
    context(),
  )) as { id: string };
  await expect(
    update(
      null,
      { input: { id: active.id, boardGameId: "g2" } },
      context(),
    ),
  ).rejects.toThrow("这款桌游已下架");
});

function inventoryRowCount(storeId: string): number {
  return (
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM store_inventory WHERE store_id=?")
      .get(storeId) as { n: number }
  ).n;
}

function sharedStoresWithInventory(): string[] {
  return (
    fixture.sqlite
      .prepare(
        "SELECT id FROM stores s WHERE inventory_mode='shared' AND EXISTS (SELECT 1 FROM store_inventory i WHERE i.store_id=s.id) ORDER BY id",
      )
      .all() as { id: string }[]
  ).map((row) => row.id);
}

it("rolls back the inventory insert when switching the store to managed fails mid-batch", async () => {
  addStore("s2");
  fixture.sqlite.exec(
    "CREATE TRIGGER fail_store_mode BEFORE UPDATE OF inventory_mode ON stores WHEN NEW.inventory_mode='managed' BEGIN SELECT RAISE(ABORT,'forced mode failure'); END",
  );

  await expect(addInventory("s2", "g1")).rejects.toThrow(
    "forced mode failure",
  );

  expect(await storeMode("s2")).toBe("shared");
  expect(inventoryRowCount("s2")).toBe(0);
  expect(sharedStoresWithInventory()).toEqual([]);

  fixture.sqlite.exec("DROP TRIGGER fail_store_mode");
  await addInventory("s2", "g1");
  expect(await storeMode("s2")).toBe("managed");
  expect(inventoryRowCount("s2")).toBe(1);
});

it("switches both stores to managed when moving an inventory row across stores", async () => {
  addStore("s2");
  const [movedId] = await inventoryIds("s1");
  await upsertInventory(
    null,
    {
      input: {
        id: movedId,
        storeId: "s2",
        boardGameId: "g1",
        quantity: 3,
        status: "available",
      },
    },
    staffContext(),
  );

  expect(await storeMode("s1")).toBe("managed");
  expect(await storeMode("s2")).toBe("managed");
  expect(await listGameIds("s1")).toEqual([]);
  expect(await listGameIds("s2")).toEqual(["g1"]);
  expect(
    fixture.sqlite
      .prepare("SELECT store_id,quantity FROM store_inventory WHERE id=?")
      .get(movedId),
  ).toEqual({ store_id: "s2", quantity: 3 });
  expect(sharedStoresWithInventory()).toEqual([]);
});

it("does not switch a store to managed when the edited inventory id does not exist", async () => {
  addStore("s3");
  await expect(
    upsertInventory(
      null,
      {
        input: {
          id: "missing-inventory",
          storeId: "s3",
          boardGameId: "g1",
          quantity: 1,
          status: "available",
        },
      },
      staffContext(),
    ),
  ).rejects.toThrow("库存记录不存在");
  expect(await storeMode("s3")).toBe("shared");
  expect(inventoryRowCount("s3")).toBe(0);
});

it("atomic shared restore refuses when an inventory row appears before its UPDATE runs", async () => {
  addStore("s2", "managed");
  const d1 = fixture.d1 as unknown as {
    prepare: (query: string) => unknown;
  };
  const originalPrepare = d1.prepare.bind(d1);
  let injected = false;
  d1.prepare = (query: string) => {
    if (!injected && query.includes("inventory_mode = 'shared'")) {
      injected = true;
      // Simulate a first stock write winning the race just before the
      // conditional UPDATE executes (it would also set managed in its batch).
      fixture.sqlite
        .prepare(
          "INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status) VALUES ('race-inv','s2','g1',1,'available')",
        )
        .run();
    }
    return originalPrepare(query);
  };

  await expect(
    setInventoryMode(
      null,
      { storeId: "s2", mode: "shared" },
      staffContext(),
    ),
  ).rejects.toThrow("请先清空该门店的库存记录");
  d1.prepare = originalPrepare;

  expect(await storeMode("s2")).toBe("managed");
  expect(inventoryRowCount("s2")).toBe(1);
  expect(sharedStoresWithInventory()).toEqual([]);
});

it("rejects a stale cross-store edit and does not re-enable shared mode on the old source store", async () => {
  addStore("s3");
  addStore("s4");
  const [movedId] = await inventoryIds("s1");
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let interleaved = false;
  d1.batch = async (statements) => {
    if (!interleaved) {
      interleaved = true;
      // Admin B moves the same row s1 -> s3 and restores the now-empty s1
      // to shared, after admin A already read existing.store_id = s1.
      fixture.sqlite.exec(`
        UPDATE store_inventory SET store_id='s3' WHERE id='${movedId}';
        UPDATE stores SET inventory_mode='managed' WHERE id='s3';
        UPDATE stores SET inventory_mode='shared' WHERE id='s1';
      `);
    }
    return originalBatch(statements);
  };

  await expect(
    upsertInventory(
      null,
      {
        input: {
          id: movedId,
          storeId: "s4",
          boardGameId: "g1",
          quantity: 9,
          status: "available",
        },
      },
      staffContext(),
    ),
  ).rejects.toThrow("库存记录已变化，请刷新后重试");
  d1.batch = originalBatch;

  expect(await storeMode("s1")).toBe("shared");
  expect(await storeMode("s3")).toBe("managed");
  expect(await storeMode("s4")).toBe("shared");
  expect(inventoryRowCount("s4")).toBe(0);
  expect(
    fixture.sqlite
      .prepare("SELECT store_id,quantity FROM store_inventory WHERE id=?")
      .get(movedId),
  ).toEqual({ store_id: "s3", quantity: 2 });
  expect(sharedStoresWithInventory()).toEqual([]);
});

it("does not report shared success when the last inventory row disappears after the conditional UPDATE missed", async () => {
  addStore("s2");
  await addInventory("s2", "g1");
  type PreparedLike = {
    bind: (...args: unknown[]) => { run: () => Promise<unknown> };
  };
  const d1 = fixture.d1 as unknown as {
    prepare: (query: string) => PreparedLike;
  };
  const originalPrepare = d1.prepare.bind(d1);
  let intercepted = false;
  d1.prepare = (query: string) => {
    const statement = originalPrepare(query);
    if (intercepted || !query.includes("inventory_mode = 'shared'"))
      return statement;
    intercepted = true;
    return {
      bind: (...args: unknown[]) => {
        const bound = statement.bind(...args);
        return {
          run: async () => {
            // The guarded UPDATE misses because inventory still exists; then
            // another request deletes the final row before we re-read.
            const result = await bound.run();
            fixture.sqlite
              .prepare("DELETE FROM store_inventory WHERE store_id='s2'")
              .run();
            return result;
          },
        };
      },
    };
  };

  await expect(
    setInventoryMode(
      null,
      { storeId: "s2", mode: "shared" },
      staffContext(),
    ),
  ).rejects.toThrow("门店库存模式已变化，请重试");
  d1.prepare = originalPrepare;

  expect(await storeMode("s2")).toBe("managed");
  expect(inventoryRowCount("s2")).toBe(0);
  await setInventoryMode(
    null,
    { storeId: "s2", mode: "shared" },
    staffContext(),
  );
  expect(await storeMode("s2")).toBe("shared");
});

it("an explicit missing or closed store returns an empty library instead of the shared games", async () => {
  addStore("s2");
  fixture.sqlite
    .prepare("UPDATE stores SET is_active=0 WHERE id='s2'")
    .run();
  expect(await listGameIds("missing-store")).toEqual([]);
  expect(await listGameIds("s2")).toEqual([]);

  // An active shared-mode store and an omitted store still use the shared library.
  addStore("s3");
  expect(await listGameIds("s3")).toEqual(["g1", "g2"]);
  const allShared = (await ownedBoardGames(
    null,
    { input: { pagination: { offset: 0, limit: 20 } } },
    context(),
  )) as Array<{ id: string }>;
  expect(allShared.map((game) => game.id).sort()).toEqual(["g1", "g2"]);

  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "closed store active",
          storeId: "s2",
          boardGameId: "g1",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("门店暂停营业");
});

it("treats empty store ids and non-active (including NULL) store statuses as empty libraries", async () => {
  addStore("s2");
  fixture.sqlite
    .prepare("UPDATE stores SET is_active=0 WHERE id='s2'")
    .run();
  addStore("s3");
  fixture.sqlite
    .prepare("UPDATE stores SET is_active=NULL WHERE id='s3'")
    .run();
  const request = async (storeId: string) =>
    (await ownedBoardGames(
      null,
      { input: { storeId, pagination: { offset: 0, limit: 20 } } },
      context(),
    )) as Array<{ id: string }>;

  expect(await request("")).toEqual([]);
  expect(await request("   ")).toEqual([]);
  expect(await request("s2")).toEqual([]);
  expect(await request("s3")).toEqual([]);
  expect(await request("missing-store")).toEqual([]);

  // Omitting the store still means the shared library.
  const allShared = (await ownedBoardGames(
    null,
    { input: { pagination: { offset: 0, limit: 20 } } },
    context(),
  )) as Array<{ id: string }>;
  expect(allShared.map((game) => game.id).sort()).toEqual(["g1", "g2"]);

  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "null-active store",
          storeId: "s3",
          boardGameId: "g1",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("门店暂停营业");
});

it("rejects explicit empty or whitespace store ids when creating an active", async () => {
  for (const storeId of ["", "   "]) {
    await expect(
      create(
        null,
        {
          input: boardInput({
            title: "empty store id",
            storeId,
            boardGameId: "g2",
          }),
        },
        context(),
      ),
    ).rejects.toThrow("门店不能为空");
  }
});

it("rejects inventory writes for hidden or staged board games", async () => {
  addStore("s2");
  fixture.sqlite.exec(
    "UPDATE board_games_table SET removeDate=1700000000000 WHERE id='g2'",
  );
  await expect(addInventory("s2", "g2")).rejects.toThrow(
    "已下架或正在同步",
  );
  fixture.sqlite.exec(
    "UPDATE board_games_table SET removeDate=1900000000000 WHERE id='g2'",
  );
  await expect(addInventory("s2", "g2")).rejects.toThrow(
    "已下架或正在同步",
  );
});

it("shows a NULL inventory status as unknown instead of available", async () => {
  fixture.sqlite.exec(
    "UPDATE store_inventory SET status=NULL, quantity=2 WHERE id='inv1'",
  );
  const rows = (await storeInventory(
    null,
    { storeId: "s1" },
    staffContext(),
  )) as Array<{ status: string }>;
  expect(rows).toEqual([expect.objectContaining({ status: "unknown" })]);
});

it("rejects a new inventory write when the game is hidden before the write batch", async () => {
  addStore("s2");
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
          "UPDATE board_games_table SET removeDate=1700000000000 WHERE id='g1'",
        )
        .run();
    }
    return originalBatch(statements);
  };
  await expect(addInventory("s2", "g1")).rejects.toThrow(
    "已下架或正在同步",
  );
  d1.batch = originalBatch;
  expect(await storeMode("s2")).toBe("shared");
  expect(inventoryRowCount("s2")).toBe(0);
});

it("rejects a cross-store inventory edit when the game is hidden before the write batch", async () => {
  addStore("s2");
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
          "UPDATE board_games_table SET removeDate=1700000000000 WHERE id='g1'",
        )
        .run();
    }
    return originalBatch(statements);
  };
  await expect(
    upsertInventory(
      null,
      {
        input: {
          id: "inv1",
          storeId: "s2",
          boardGameId: "g1",
          quantity: 9,
          status: "available",
        },
      },
      staffContext(),
    ),
  ).rejects.toThrow("库存记录已变化，请刷新后重试");
  d1.batch = originalBatch;
  expect(await storeMode("s2")).toBe("shared");
  expect(
    fixture.sqlite
      .prepare("SELECT store_id, quantity FROM store_inventory WHERE id='inv1'")
      .get(),
  ).toEqual({ store_id: "s1", quantity: 2 });
});

it("rejects explicit empty board game ids when creating or editing an active", async () => {
  await expect(
    create(
      null,
      { input: boardInput({ title: "empty game", boardGameId: "   " }) },
      context(),
    ),
  ).rejects.toThrow("桌游不能为空");
  const active = (await create(
    null,
    { input: boardInput({ title: "without game" }) },
    context(),
  )) as { id: string };
  await expect(
    update(null, { input: { id: active.id, boardGameId: "" } }, context()),
  ).rejects.toThrow("桌游不能为空");
});

it("rejects creating an active when the game is hidden before the write batch", async () => {
  const before = (
    fixture.sqlite.prepare("SELECT count(*) AS n FROM actives").get() as {
      n: number;
    }
  ).n;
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
          "UPDATE board_games_table SET removeDate=1700000000000 WHERE id='g1'",
        )
        .run();
    }
    return originalBatch(statements);
  };
  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "raced game",
          storeId: "s1",
          boardGameId: "g1",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("已下架");
  d1.batch = originalBatch;
  expect(
    (
      fixture.sqlite.prepare("SELECT count(*) AS n FROM actives").get() as {
        n: number;
      }
    ).n,
  ).toBe(before);
});

it("rejects editing an active when the game is hidden before the write batch", async () => {
  const active = (await create(
    null,
    {
      input: boardInput({
        title: "before race",
        storeId: "s1",
        boardGameId: "g1",
      }),
    },
    context(),
  )) as { id: string };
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
          "UPDATE board_games_table SET removeDate=1700000000000 WHERE id='g1'",
        )
        .run();
    }
    return originalBatch(statements);
  };
  await expect(
    update(null, { input: { id: active.id, title: "after race" } }, context()),
  ).rejects.toThrow("已下架");
  d1.batch = originalBatch;
  expect(
    fixture.sqlite
      .prepare("SELECT title FROM actives WHERE id=?")
      .get(active.id),
  ).toEqual({ title: "before race" });
});

it("rejects creating an active when the store closes or managed stock disappears before the write batch", async () => {
  const before = (
    fixture.sqlite.prepare("SELECT count(*) AS n FROM actives").get() as {
      n: number;
    }
  ).n;
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let injected = false;
  d1.batch = async (statements) => {
    if (!injected) {
      injected = true;
      fixture.sqlite
        .prepare("UPDATE stores SET is_active=0 WHERE id='s1'")
        .run();
    }
    return originalBatch(statements);
  };
  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "closed store race",
          storeId: "s1",
          boardGameId: "g1",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("门店暂停营业");
  d1.batch = originalBatch;

  fixture.sqlite
    .prepare("UPDATE stores SET is_active=1 WHERE id='s1'")
    .run();
  injected = false;
  d1.batch = async (statements) => {
    if (!injected) {
      injected = true;
      fixture.sqlite
        .prepare(
          "UPDATE store_inventory SET status='unavailable' WHERE id='inv1'",
        )
        .run();
    }
    return originalBatch(statements);
  };
  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "stock race",
          storeId: "s1",
          boardGameId: "g1",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("没有这款桌游的库存");
  d1.batch = originalBatch;
  expect(
    (
      fixture.sqlite.prepare("SELECT count(*) AS n FROM actives").get() as {
        n: number;
      }
    ).n,
  ).toBe(before);
});

it("rejects adding over abnormal stock and preserves omitted status/notes", async () => {
  fixture.sqlite.exec(
    "UPDATE store_inventory SET status=NULL, notes='keep me' WHERE id='inv1'",
  );
  await expect(addInventory("s1", "g1")).rejects.toThrow("状态异常");
  expect(
    fixture.sqlite
      .prepare(
        "SELECT quantity, status, notes FROM store_inventory WHERE id='inv1'",
      )
      .get(),
  ).toEqual({ quantity: 2, status: null, notes: "keep me" });

  const edited = (await upsertInventory(
    null,
    {
      input: {
        id: "inv1",
        storeId: "s1",
        boardGameId: "g1",
        quantity: 5,
      },
    },
    staffContext(),
  )) as { status: string };
  expect(edited.status).toBe("unknown");
  expect(
    fixture.sqlite
      .prepare(
        "SELECT quantity, status, notes FROM store_inventory WHERE id='inv1'",
      )
      .get(),
  ).toEqual({ quantity: 5, status: null, notes: "keep me" });

  const fixed = (await upsertInventory(
    null,
    {
      input: {
        id: "inv1",
        storeId: "s1",
        boardGameId: "g1",
        quantity: 5,
        status: "available",
      },
    },
    staffContext(),
  )) as { status: string };
  expect(fixed.status).toBe("available");
  expect(
    fixture.sqlite
      .prepare(
        "SELECT quantity, status, notes FROM store_inventory WHERE id='inv1'",
      )
      .get(),
  ).toEqual({ quantity: 5, status: "available", notes: "keep me" });

  await addInventory("s1", "g1");
  expect(
    fixture.sqlite
      .prepare(
        "SELECT quantity, status, notes FROM store_inventory WHERE id='inv1'",
      )
      .get(),
  ).toEqual({ quantity: 1, status: "available", notes: "keep me" });
});

it("validates the live active game when editing only the date", async () => {
  fixture.sqlite.exec(`
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status)
      VALUES ('inv-g2','s1','g2',0,'unavailable');
  `);
  const active = (await create(
    null,
    {
      input: boardInput({
        title: "partial edit race",
        date: future(7),
        storeId: "s1",
        boardGameId: "g1",
      }),
    },
    context(),
  )) as { id: string };
  const d1 = fixture.d1 as unknown as {
    batch: (statements: unknown[]) => Promise<unknown>;
  };
  const originalBatch = d1.batch.bind(d1);
  let injected = false;
  d1.batch = async (statements) => {
    if (!injected) {
      injected = true;
      fixture.sqlite
        .prepare("UPDATE actives SET board_game_id='g2' WHERE id=?")
        .run(active.id);
    }
    return originalBatch(statements);
  };
  await expect(
    update(
      null,
      { input: { id: active.id, date: future(8) } },
      context(),
    ),
  ).rejects.toThrow("没有这款桌游的库存");
  d1.batch = originalBatch;
  expect(
    fixture.sqlite
      .prepare("SELECT board_game_id, date FROM actives WHERE id=?")
      .get(active.id),
  ).toEqual({ board_game_id: "g2", date: future(7) });
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM user_notifications")
      .get(),
  ).toEqual({ n: 0 });
});

it("attributes a maxPlayers edit failure to the concurrently hidden game", async () => {
  const active = (await create(
    null,
    {
      input: boardInput({
        title: "max players race",
        storeId: "s1",
        boardGameId: "g1",
      }),
    },
    context(),
  )) as { id: string };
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
          "UPDATE board_games_table SET removeDate=1700000000000 WHERE id='g1'",
        )
        .run();
    }
    return originalBatch(statements);
  };
  await expect(
    update(
      null,
      { input: { id: active.id, maxPlayers: 5 } },
      context(),
    ),
  ).rejects.toThrow("已下架");
  d1.batch = originalBatch;
  expect(
    fixture.sqlite
      .prepare("SELECT max_players FROM actives WHERE id=?")
      .get(active.id),
  ).toEqual({ max_players: 4 });
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM user_notifications")
      .get(),
  ).toEqual({ n: 0 });
});
