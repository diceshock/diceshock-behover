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

function context({ userId = "alice", role = "customer" } = {}) {
  return {
    db: fixture.db,
    role,
    userId,
    preferredStoreId: null,
    env: { DB: fixture.d1, AUTH_URL: "http://127.0.0.1:5173" },
  } as unknown as GQLContext;
}

const staffContext = () => context({ userId: "staff", role: "staff" });
const adminContext = () => context({ userId: "admin", role: "admin" });
const create = activesResolvers.Mutation.createActive as unknown as Resolver;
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
const actives = activesResolvers.Query.actives as unknown as Resolver;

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
  )) as Array<{ id: string; stock: number | null }>;
  return games.map((game) => game.id).sort();
}

it("inserting inventory into a shared store keeps shared mode until an admin enables managed mode", async () => {
  addStore("s2");
  expect(await listGameIds("s2")).toEqual(["g1", "g2"]);
  await addInventory("s2", "g1");
  expect(await storeMode("s2")).toBe("shared");
  expect(await listGameIds("s2")).toEqual(["g1", "g2"]);

  await setInventoryMode(
    null,
    { storeId: "s2", mode: "managed" },
    adminContext(),
  );
  expect(await storeMode("s2")).toBe("managed");
  expect(await listGameIds("s2")).toEqual(["g1"]);
  const games = (await ownedBoardGames(
    null,
    { input: { storeId: "s2", pagination: { offset: 0, limit: 20 } } },
    context(),
  )) as Array<{ id: string; stock: number | null }>;
  expect(games).toEqual([expect.objectContaining({ id: "g1", stock: 1 })]);
});

it("only admins can switch inventory mode and rejected switches leave it unchanged", async () => {
  addStore("s2");
  await expect(
    setInventoryMode(
      null,
      { storeId: "s2", mode: "managed" },
      staffContext(),
    ),
  ).rejects.toThrow("Admin access required");
  expect(await storeMode("s2")).toBe("shared");

  await setInventoryMode(
    null,
    { storeId: "s2", mode: "managed" },
    adminContext(),
  );
  expect(await storeMode("s2")).toBe("managed");
  await expect(
    setInventoryMode(
      null,
      { storeId: "s2", mode: "shared" },
      staffContext(),
    ),
  ).rejects.toThrow("Admin access required");
  expect(await storeMode("s2")).toBe("managed");

  await setInventoryMode(
    null,
    { storeId: "s2", mode: "shared" },
    adminContext(),
  );
  expect(await storeMode("s2")).toBe("shared");
});

it("keeps a managed store empty after deleting its last row until shared mode is explicitly restored", async () => {
  addStore("s2");
  await addInventory("s2", "g1");
  await setInventoryMode(
    null,
    { storeId: "s2", mode: "managed" },
    adminContext(),
  );
  const rows = (await storeInventory(
    null,
    { storeId: "s2" },
    staffContext(),
  )) as Array<{ id: string }>;
  await removeInventory(null, { id: rows[0].id }, staffContext());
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

  await setInventoryMode(
    null,
    { storeId: "s2", mode: "shared" },
    adminContext(),
  );
  expect(await storeMode("s2")).toBe("shared");
  expect(await listGameIds("s2")).toEqual(["g1", "g2"]);
});

it("refuses restoring shared mode while inventory rows exist", async () => {
  addStore("s2", "managed");
  await addInventory("s2", "g1");
  await expect(
    setInventoryMode(
      null,
      { storeId: "s2", mode: "shared" },
      adminContext(),
    ),
  ).rejects.toThrow("请先清空该门店的库存记录");
  expect(await storeMode("s2")).toBe("managed");
});

it("edits only quantity, status and notes for an inventory row and rejects store or game changes", async () => {
  addStore("s2");
  await expect(
    upsertInventory(
      null,
      {
        input: {
          id: "inv1",
          storeId: "s2",
          boardGameId: "g1",
          quantity: 3,
          status: "available",
        },
      },
      staffContext(),
    ),
  ).rejects.toThrow("不支持跨店移动或更换桌游");
  await expect(
    upsertInventory(
      null,
      {
        input: {
          id: "inv1",
          storeId: "s1",
          boardGameId: "g2",
          quantity: 3,
          status: "available",
        },
      },
      staffContext(),
    ),
  ).rejects.toThrow("不支持跨店移动或更换桌游");

  const updated = (await upsertInventory(
    null,
    {
      input: {
        id: "inv1",
        storeId: "s1",
        boardGameId: "g1",
        quantity: 5,
        status: "damaged",
        notes: "keep me",
      },
    },
    staffContext(),
  )) as { quantity: number; status: string; notes: string | null };
  expect(updated).toMatchObject({
    quantity: 5,
    status: "damaged",
    notes: "keep me",
  });
  const edited = (await upsertInventory(
    null,
    {
      input: {
        id: "inv1",
        storeId: "s1",
        boardGameId: "g1",
        quantity: 7,
      },
    },
    staffContext(),
  )) as { quantity: number; status: string; notes: string | null };
  expect(edited).toMatchObject({
    quantity: 7,
    status: "damaged",
    notes: "keep me",
  });
  expect(await storeMode("s2")).toBe("shared");
});

it("rejects adding over abnormal stock and preserves status/notes when omitted on edit", async () => {
  fixture.sqlite.exec(
    "UPDATE store_inventory SET status=NULL, notes='keep me' WHERE id='inv1'",
  );
  await expect(addInventory("s1", "g1")).rejects.toThrow("状态异常");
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
      .prepare("SELECT notes FROM store_inventory WHERE id='inv1'")
      .get(),
  ).toEqual({ notes: "keep me" });
});

it("returns an empty library for missing, closed or explicitly empty stores", async () => {
  addStore("s2");
  fixture.sqlite
    .prepare("UPDATE stores SET is_active=0 WHERE id='s2'")
    .run();
  for (const storeId of ["", "   ", "missing", "s2"]) {
    expect(await listGameIds(storeId)).toEqual([]);
  }
  await expect(
    create(
      null,
      {
        input: boardInput({
          title: "closed store",
          storeId: "s2",
          boardGameId: "g1",
        }),
      },
      context(),
    ),
  ).rejects.toThrow("门店暂停营业");
});

it("rejects inventory writes for hidden board games", async () => {
  addStore("s2");
  fixture.sqlite.exec(
    "UPDATE board_games_table SET removeDate=1700000000000 WHERE id='g2'",
  );
  await expect(addInventory("s2", "g2")).rejects.toThrow("已下架");
});

it("keeps the scraped cover for historical games without a usable gstone id", async () => {
  const cover =
    "https://oss.gstonegames.com/static/image/gameimgZh/historical.jpg";
  // The content column is a BLOB in production; a relational query that
  // selected it directly would fail SQLite JSON aggregation.
  fixture.sqlite
    .prepare(
      "UPDATE board_games_table SET gstone_id=NULL, content=? WHERE id='g1'",
    )
    .run(new TextEncoder().encode(JSON.stringify({ sch_cover_url: cover })));

  const inventory = (await storeInventory(
    null,
    { storeId: "s1" },
    staffContext(),
  )) as Array<{
    boardGame: { gstoneId: number | null; coverUrl: string | null };
  }>;
  expect(inventory).toEqual([
    expect.objectContaining({
      boardGame: expect.objectContaining({
        gstoneId: null,
        coverUrl: cover,
      }),
    }),
  ]);

  const created = (await create(
    null,
    {
      input: boardInput({
        title: "历史桌游封面",
        storeId: "s1",
        boardGameId: "g1",
      }),
    },
    context(),
  )) as {
    id: string;
    boardGame: { gstoneId: number | null; coverUrl: string | null };
  };
  expect(created.boardGame).toMatchObject({ gstoneId: null, coverUrl: cover });
  const second = (await create(
    null,
    {
      input: boardInput({
        title: "历史桌游封面二",
        date: future(8),
        storeId: "s1",
        boardGameId: "g1",
      }),
    },
    context(),
  )) as { id: string };

  const listed = (await actives(
    null,
    { input: { storeId: "s1" } },
    context(),
  )) as {
    items: Array<{
      id: string;
      boardGame: { coverUrl: string | null };
    }>;
  };
  expect(listed.items).toHaveLength(2);
  expect(new Set(listed.items.map((item) => item.id))).toEqual(
    new Set([created.id, second.id]),
  );
  expect(listed.items.every((item) => item.boardGame.coverUrl === cover)).toBe(
    true,
  );
});
