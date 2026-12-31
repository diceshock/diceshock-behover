import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GQLContext } from "@/server/graphql/context";
import { activesResolvers } from "@/server/graphql/resolvers/actives";
import { inventoryResolvers } from "@/server/graphql/resolvers/inventory";
import { notificationResolvers } from "@/server/graphql/resolvers/notifications";
import { usersResolvers } from "@/server/graphql/resolvers/users";
import { createActiveDatabase } from "./database";

let fixture: ReturnType<typeof createActiveDatabase>;
beforeEach(() => {
  fixture = createActiveDatabase();
});
afterEach(() => fixture.sqlite.close());

type CtxOptions = {
  userId?: string | null;
  role?: string;
  d1?: GQLContext["env"]["DB"];
};

function context({
  userId = "alice",
  role = "customer",
  d1,
}: CtxOptions = {}): GQLContext {
  return {
    db: fixture.db,
    role,
    userId,
    preferredStoreId: null,
    // Loopback AUTH_URL is the explicit local-mode signal that lets tests
    // publish UGC without WeChat credentials (see services/ugc.ts).
    env: {
      DB: d1 ?? fixture.d1,
      AUTH_URL: "http://127.0.0.1:5173",
    } as unknown as GQLContext["env"],
  } as unknown as GQLContext;
}

type Resolver = (
  source: unknown,
  args: unknown,
  ctx: GQLContext,
) => Promise<unknown>;

const create = activesResolvers.Mutation.createActive as unknown as Resolver;
const update = activesResolvers.Mutation.updateActive as unknown as Resolver;
const remove = activesResolvers.Mutation.removeActive as unknown as Resolver;
const join = activesResolvers.Mutation.joinActive as unknown as Resolver;
const leave = activesResolvers.Mutation.leaveActive as unknown as Resolver;
const list = activesResolvers.Query.actives as unknown as Resolver;
const detail = activesResolvers.Query.active as unknown as Resolver;
const mine = activesResolvers.Query.myActives as unknown as Resolver;
const hide = activesResolvers.Mutation.hideActive as unknown as Resolver;
const restore = activesResolvers.Mutation.restoreActive as unknown as Resolver;
const batchRemove = activesResolvers.Mutation
  .batchRemoveActives as unknown as Resolver;
const participants = activesResolvers.Query
  .activeParticipants as unknown as Resolver;
const myNotifications = notificationResolvers.Query
  .myNotifications as unknown as Resolver;
const unreadCount = notificationResolvers.Query
  .notificationUnreadCount as unknown as Resolver;
const markRead = notificationResolvers.Mutation
  .markNotificationsRead as unknown as Resolver;
const ownedBoardGames = usersResolvers.Query
  .ownedBoardGames as unknown as Resolver;
const upsertInventory = inventoryResolvers.Mutation
  .upsertStoreInventory as unknown as Resolver;
const removeInventory = inventoryResolvers.Mutation
  .removeStoreInventory as unknown as Resolver;
const setInventoryMode = inventoryResolvers.Mutation
  .setStoreInventoryMode as unknown as Resolver;

const DAY = 86400000;
function future(days: number): string {
  return new Date(Date.now() + 8 * 3600000 + days * DAY)
    .toISOString()
    .slice(0, 10);
}

function boardInput(overrides: Record<string, unknown> = {}) {
  return {
    title: "周五晚《阿瓦隆》新手局",
    date: future(7),
    time: "19:30",
    maxPlayers: 6,
    ...overrides,
  };
}

async function createBoard(overrides: Record<string, unknown> = {}) {
  return (await create(
    null,
    { input: boardInput(overrides) },
    context(),
  )) as unknown as { id: string } & Record<string, unknown>;
}

describe("player-organized actives", () => {
  it("1 | rejects unauthenticated create", async () => {
    await expect(
      create(null, { input: boardInput() }, context({ userId: null, role: "public" })),
    ).rejects.toThrow("Authentication");
  });

  it("2 | creates a board group and auto-joins the creator", async () => {
    const active = await createBoard();
    expect(active.kind).toBe("board");
    expect(active.format).toBeNull();

    const listResult = (await mine(null, {}, context())) as Array<
      Record<string, unknown>
    >;
    expect(listResult).toHaveLength(1);

    const fetched = (await detail(
      null,
      { id: active.id },
      context(),
    )) as Record<string, unknown>;
    const registrations = fetched.registrations as Array<
      Record<string, unknown>
    >;
    expect(registrations).toHaveLength(1);
    expect(registrations[0].nickname).toBe("Alice");
  });

  it("3 | rejects trpg kind and past dates", async () => {
    await expect(
      create(null, { input: boardInput({ kind: "trpg" }) }, context()),
    ).rejects.toThrow();
    await expect(
      create(null, { input: boardInput({ date: "2020-01-01" }) }, context()),
    ).rejects.toThrow("过去的局");
  });

  it("4 | enforces mahjong people and format", async () => {
    const mahjong = (kind: string, format?: string, maxPlayers = 4) =>
      create(
        null,
        {
          input: boardInput({ kind, format, maxPlayers }),
        },
        context(),
      );
    await expect(mahjong("mahjong", undefined, 5)).rejects.toThrow();
    await expect(mahjong("mahjong", undefined, 4)).rejects.toThrow("东风");
    const created = (await mahjong("mahjong", "东风", 4)) as Record<
      string,
      unknown
    >;
    expect(created.kind).toBe("mahjong");
    expect(created.format).toBe("东风");
  });

  it("4a | rejects a historical mahjong active with no format until a format is chosen", async () => {
    const active = await createBoard({
      title: "历史日麻局",
      kind: "mahjong",
      format: "东风",
      maxPlayers: 4,
    });
    fixture.sqlite
      .prepare("UPDATE actives SET format = NULL, time = NULL WHERE id = ?")
      .run(active.id);
    await expect(
      update(null, { input: { id: active.id, title: "只改标题" } }, context()),
    ).rejects.toThrow("请选择东风或半庄");
    const persisted = fixture.sqlite
      .prepare("SELECT title, format, time FROM actives WHERE id = ?")
      .get(active.id) as {
      title: string;
      format: string | null;
      time: string | null;
    };
    expect(persisted.title).toBe("历史日麻局");
    expect(persisted.format).toBeNull();
    expect(persisted.time).toBeNull();

    const updated = (await update(
      null,
      { input: { id: active.id, title: "补选半庄", format: "半庄" } },
      context(),
    )) as Record<string, unknown>;
    expect(updated.format).toBe("半庄");
    expect(updated.time).toBeNull();
  });

  it("5 | limits players to three upcoming groups", async () => {
    await createBoard({ title: "A" });
    await createBoard({ title: "B", date: future(8) });
    await createBoard({ title: "C", date: future(9) });
    await expect(createBoard({ title: "D", date: future(10) })).rejects.toThrow(
      "同时最多",
    );
  });

  it("5b | reports the active limit when the fourth group also names a store and game", async () => {
    const refs = { storeId: "s1", boardGameId: "g1" };
    await createBoard({ title: "A", ...refs });
    await createBoard({ title: "B", date: future(8), ...refs });
    await createBoard({ title: "C", date: future(9), ...refs });
    await expect(
      createBoard({ title: "D", date: future(10), ...refs }),
    ).rejects.toThrow("同时最多");
    await expect(
      createBoard({ title: "E", date: future(10) }),
    ).rejects.toThrow("同时最多");
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS n FROM actives WHERE creator_id='alice'")
        .get(),
    ).toEqual({ n: 3 });
  });

  it("6 | filters the public list by kind", async () => {
    await createBoard({ title: "board group" });
    await create(
      null,
      {
        input: boardInput({
          title: "mahjong group",
          kind: "mahjong",
          format: "半庄",
          maxPlayers: 4,
        }),
      },
      context({ userId: "bob" }),
    );
    const all = (await list(null, { input: {} }, context())) as {
      items: Array<Record<string, unknown>>;
    };
    expect(all.items).toHaveLength(2);
    const mahjong = (await list(
      null,
      { input: { kind: "mahjong" } },
      context(),
    )) as { items: Array<Record<string, unknown>> };
    expect(mahjong.items).toHaveLength(1);
    expect(mahjong.items[0].kind).toBe("mahjong");
  });

  it("7 | lets only the creator edit, with the same validation", async () => {
    const active = await createBoard();
    await expect(
      update(
        null,
        { input: { id: active.id, title: "hijack" } },
        context({ userId: "bob" }),
      ),
    ).rejects.toThrow("Owner");
    const updated = (await update(
      null,
      { input: { id: active.id, title: "改过的标题" } },
      context(),
    )) as Record<string, unknown>;
    expect(updated.title).toBe("改过的标题");
    await expect(
      update(
        null,
        { input: { id: active.id, date: "2020-01-01" } },
        context(),
      ),
    ).rejects.toThrow("过去的局");
  });

  it("8 | blocks creator cancel while others are joined", async () => {
    const active = await createBoard({ maxPlayers: 3 });
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    await expect(remove(null, { id: active.id }, context())).rejects.toThrow(
      "已有 1 人报名",
    );
    await leave(
      null,
      { activeId: active.id },
      context({ userId: "bob" }),
    );
    await remove(null, { id: active.id }, context());
    const remaining = (await mine(null, {}, context())) as unknown[];
    expect(remaining).toHaveLength(0);
  });

  it("10 | binds a board game and validates its id", async () => {
    const active = await createBoard({ boardGameId: "g1" });
    const fetched = (await detail(
      null,
      { id: active.id },
      context(),
    )) as Record<string, unknown>;
    expect(fetched.boardGame).toMatchObject({
      id: "g1",
      schName: "Test Game",
    });
    await expect(createBoard({ boardGameId: "missing" })).rejects.toThrow(
      "桌游不存在",
    );
  });

  it("11 | refuses to shrink below the joined players", async () => {
    const active = await createBoard({ maxPlayers: 4 });
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "carol" }),
    );
    await expect(
      update(
        null,
        { input: { id: active.id, maxPlayers: 2 } },
        context(),
      ),
    ).rejects.toThrow("已有 3 人报名");
    const shrunk = (await update(
      null,
      { input: { id: active.id, maxPlayers: 3 } },
      context(),
    )) as Record<string, unknown>;
    expect(shrunk.maxPlayers).toBe(3);
  });

  it("12 | hides an active from public lists and blocks joining", async () => {
    const active = await createBoard();
    const staffCtx = context({ userId: "staff", role: "staff" });
    await hide(null, { id: active.id, reason: "门店下架" }, staffCtx);
    const publicList = (await list(null, { input: {} }, context())) as {
      items: Array<Record<string, unknown>>;
    };
    expect(publicList.items.map((item) => item.id)).not.toContain(active.id);
    await expect(
      detail(null, { id: active.id }, context()),
    ).rejects.toThrow("约局不存在或已下架");
    await expect(
      join(
        null,
        { input: { activeId: active.id } },
        context({ userId: "bob" }),
      ),
    ).rejects.toThrow("约局不存在或已下架");
    await restore(null, { id: active.id }, staffCtx);
    const restored = (await detail(
      null,
      { id: active.id },
      context(),
    )) as Record<string, unknown>;
    expect(restored.id).toBe(active.id);
  });

  it("13 | returns a public creator identity and official flag", async () => {
    const playerActive = await createBoard();
    const playerDetail = (await detail(
      null,
      { id: playerActive.id },
      context(),
    )) as Record<string, unknown>;
    const playerCreator = playerDetail.creator as Record<string, unknown>;
    expect(playerCreator).toMatchObject({
      name: "Alice",
      nickname: "Alice",
      role: "CUSTOMER",
      uid: null,
    });
    const publicCreator = playerDetail.publicCreator as Record<string, unknown>;
    expect(publicCreator).toMatchObject({ nickname: "Alice" });
    expect(playerDetail.isOfficial).toBe(false);

    const official = (await create(
      null,
      { input: boardInput({ title: "official group" }) },
      context({ userId: "staff", role: "staff" }),
    )) as Record<string, unknown>;
    const officialDetail = (await detail(
      null,
      { id: official.id },
      context(),
    )) as Record<string, unknown>;
    expect(officialDetail.isOfficial).toBe(true);
  });

  it("14 | notifies the creator about joins and lets them read it", async () => {
    const active = await createBoard();
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    const rows = (await myNotifications(
      null,
      { offset: 0, limit: 20 },
      context(),
    )) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("有人报名了你的局");
    expect(
      await unreadCount(null, {}, context()),
    ).toBe(1);
    await markRead(
      null,
      { ids: [rows[0].id] },
      context(),
    );
    expect(await unreadCount(null, {}, context())).toBe(0);
  });

  it("15 | notifies participants when staff cancels the group", async () => {
    const active = await createBoard();
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    await remove(
      null,
      { id: active.id },
      context({ userId: "staff", role: "staff" }),
    );
    const rows = (await myNotifications(
      null,
      { offset: 0, limit: 20 },
      context({ userId: "bob" }),
    )) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("约局已取消");
  });

  it("16 | requires stock when a store and board game are both chosen", async () => {
    const stocked = (await create(
      null,
      {
        input: boardInput({
          title: "stocked group",
          storeId: "s1",
          boardGameId: "g1",
        }),
      },
      context(),
    )) as Record<string, unknown>;
    expect(stocked.id).toBeTruthy();
    await expect(
      create(
        null,
        {
          input: boardInput({
            title: "no stock group",
            storeId: "s1",
            boardGameId: "g2",
          }),
        },
        context(),
      ),
    ).rejects.toThrow("没有这款桌游的库存");
  });

  it("16b | inventory entries do not auto-switch a shared store until managed mode is enabled explicitly", async () => {
    fixture.sqlite.exec(
      "INSERT INTO stores(id,code,name,is_active,inventory_mode) VALUES ('s2','s2','Store Two',1,'shared');",
    );
    const games = (await ownedBoardGames(
      null,
      { input: { storeId: "s2", pagination: { offset: 0, limit: 20 } } },
      context(),
    )) as Array<Record<string, unknown>>;
    expect(games.map((game) => game.id).sort()).toEqual(["g1", "g2"]);
    expect(games.every((game) => game.stock === null)).toBe(true);

    const active = (await create(
      null,
      {
        input: boardInput({
          title: "shared library group",
          storeId: "s2",
          boardGameId: "g2",
        }),
      },
      context(),
    )) as Record<string, unknown>;
    expect(active.id).toBeTruthy();

    // Recording inventory keeps the store in shared mode until an admin
    // explicitly enables per-store inventory.
    await upsertInventory(
      null,
      {
        input: {
          storeId: "s2",
          boardGameId: "g1",
          quantity: 1,
          status: "available",
        },
      },
      context({ userId: "staff", role: "staff" }),
    );
    expect(
      fixture.sqlite
        .prepare("SELECT inventory_mode FROM stores WHERE id='s2'")
        .get(),
    ).toEqual({ inventory_mode: "shared" });
    expect(
      (
        (await ownedBoardGames(
          null,
          { input: { storeId: "s2", pagination: { offset: 0, limit: 20 } } },
          context(),
        )) as Array<Record<string, unknown>>
      ).map((game) => game.id),
    ).toEqual(["g1", "g2"]);
    await setInventoryMode(
      null,
      { storeId: "s2", mode: "managed" },
      context({ userId: "admin", role: "admin" }),
    );
    expect(
      (
        (await ownedBoardGames(
          null,
          { input: { storeId: "s2", pagination: { offset: 0, limit: 20 } } },
          context(),
        )) as Array<Record<string, unknown>>
      ).map((game) => game.id),
    ).toEqual(["g1"]);
    await expect(
      create(
        null,
        {
          input: boardInput({
            title: "now needs stock",
            storeId: "s2",
            boardGameId: "g2",
          }),
        },
        context(),
      ),
    ).rejects.toThrow("没有这款桌游的库存");
  });

  it("17 | validates calendar dates, time windows and the 90-day limit", async () => {
    await expect(createBoard({ date: "2026-02-30" })).rejects.toThrow(
      "日期无效",
    );
    await expect(
      createBoard({ date: future(0), time: "00:00" }),
    ).rejects.toThrow("已经过了");
    await expect(createBoard({ date: future(91) })).rejects.toThrow(
      "最多提前",
    );
    const edge = await createBoard({ date: future(90) });
    expect(edge.id).toBeTruthy();
  });

  it("18 | rejects a duplicate join without double counting", async () => {
    const active = await createBoard();
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    await expect(
      join(
        null,
        { input: { activeId: active.id } },
        context({ userId: "bob" }),
      ),
    ).rejects.toThrow("已经报过名了");
  });

  it("19 | edit cannot bypass the store stock rule", async () => {
    const active = await createBoard({
      storeId: "s1",
      boardGameId: "g1",
    });
    await expect(
      update(
        null,
        { input: { id: active.id, boardGameId: "g2" } },
        context(),
      ),
    ).rejects.toThrow("没有这款桌游的库存");
  });

  it("20 | notification reads are scoped to the owner", async () => {
    const active = await createBoard();
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    const aliceRows = (await myNotifications(
      null,
      { offset: 0, limit: 20 },
      context(),
    )) as Array<Record<string, unknown>>;
    expect(aliceRows).toHaveLength(1);
    await markRead(
      null,
      { ids: [aliceRows[0].id] },
      context({ userId: "bob" }),
    );
    expect(await unreadCount(null, {}, context())).toBe(1);
    const bobRows = (await myNotifications(
      null,
      { offset: 0, limit: 20 },
      context({ userId: "bob" }),
    )) as unknown[];
    expect(bobRows).toHaveLength(0);
  });

  it("21 | lists an active with 120 registrations without inArray limits", async () => {
    const active = await createBoard({ maxPlayers: 50 });
    const statements: string[] = [];
    for (let i = 0; i < 120; i++) {
      statements.push(
        `INSERT INTO "user"(id,name,role) VALUES ('bulk-${i}','Bulk ${i}','customer');`,
        `INSERT INTO user_info(id,uid,nickname,phone,points) VALUES ('bulk-${i}','bulk-${i}','Bulk ${i}','13800000000',0);`,
        `INSERT INTO active_registrations(id,active_id,user_id,is_watching,create_at) VALUES ('reg-${i}','${active.id}','bulk-${i}',0,${Date.now()});`,
      );
    }
    fixture.sqlite.exec(statements.join("\n"));
    const listResult = (await list(
      null,
      { input: {} },
      context(),
    )) as { items: Array<Record<string, unknown>> };
    const item = listResult.items.find((row) => row.id === active.id);
    expect(item).toBeTruthy();
    expect(
      (item?.registrations as Array<Record<string, unknown>>).length,
    ).toBe(121);
  });

  it("22 | stock filter works for 200 games without parameter overflow", async () => {
    const statements: string[] = [];
    for (let i = 0; i < 200; i++) {
      statements.push(
        `INSERT INTO board_games_table(id,sch_name,eng_name,player_num,best_player_num,removeDate) VALUES ('bulk-game-${i}','Bulk Game ${i}','Bulk Game ${i}','[2,4]','[4]',0);`,
        `INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status) VALUES ('bulk-inv-${i}','s1','bulk-game-${i}',1,'available');`,
      );
    }
    fixture.sqlite.exec(statements.join("\n"));
    const first = (await ownedBoardGames(
      null,
      { input: { storeId: "s1", pagination: { offset: 0, limit: 100 } } },
      context(),
    )) as Array<Record<string, unknown>>;
    const second = (await ownedBoardGames(
      null,
      { input: { storeId: "s1", pagination: { offset: 100, limit: 100 } } },
      context(),
    )) as Array<Record<string, unknown>>;
    expect(first).toHaveLength(100);
    expect(second).toHaveLength(100);
    expect(first[0]?.stock).toBeGreaterThan(0);
  });

  it("23 | pages myActives with upcoming groups first", async () => {
    await createBoard({ title: "A", date: future(10) });
    await createBoard({ title: "B", date: future(2) });
    await createBoard({ title: "C", date: future(5) });
    const page = (await mine(
      null,
      { offset: 0, limit: 2 },
      context(),
    )) as Array<Record<string, unknown>>;
    expect(page).toHaveLength(2);
    expect(page[0].title).toBe("B");
    const next = (await mine(
      null,
      { offset: 2, limit: 2 },
      context(),
    )) as Array<Record<string, unknown>>;
    expect(next).toHaveLength(1);
    expect(next[0].title).toBe("A");
  });

  it("24 | database unique indexes reject duplicate registrations and stock", async () => {
    const active = await createBoard();
    expect(() =>
      fixture.sqlite.exec(
        `INSERT INTO active_registrations(id,active_id,user_id,is_watching,create_at) VALUES ('dup-reg','${active.id}','alice',0,${Date.now()});`,
      ),
    ).toThrow();
    expect(() =>
      fixture.sqlite.exec(
        "INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status) VALUES ('dup-inv','s1','g1',1,'available');",
      ),
    ).toThrow();
  });

  it("9 | rejects joining a full group", async () => {
    const active = await createBoard({
      maxPlayers: 2,
      kind: "board",
      format: undefined,
    });
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    await expect(
      join(
        null,
        { input: { activeId: active.id } },
        context({ userId: "carol" }),
      ),
    ).rejects.toThrow("已经满员");
  });

  // ── P1-02: start-time guards ───────────────────────────────────────────
  it("25 | rejects joins once the group has started, while TBD today stays open", async () => {
    const tbd = await createBoard({
      title: "今天时间待定",
      date: future(0),
      time: null,
    });
    await join(
      null,
      { input: { activeId: tbd.id } },
      context({ userId: "bob" }),
    );

    const started = await createBoard({ title: "今天已开始", date: future(2) });
    fixture.sqlite
      .prepare("UPDATE actives SET date = ?, time = '00:00' WHERE id = ?")
      .run(future(0), started.id);
    await expect(
      join(
        null,
        { input: { activeId: started.id } },
        context({ userId: "bob" }),
      ),
    ).rejects.toThrow("已经开始");
    await expect(
      join(
        null,
        { input: { activeId: started.id, isWatching: true } },
        context({ userId: "carol" }),
      ),
    ).rejects.toThrow("已经开始");

    const past = await createBoard({ title: "历史局", date: future(2) });
    fixture.sqlite
      .prepare("UPDATE actives SET date = ? WHERE id = ?")
      .run(future(-1), past.id);
    await expect(
      join(
        null,
        { input: { activeId: past.id } },
        context({ userId: "bob" }),
      ),
    ).rejects.toThrow("已经开始");

    const upcoming = await createBoard({ title: "明天", date: future(1) });
    const registration = (await join(
      null,
      { input: { activeId: upcoming.id } },
      context({ userId: "bob" }),
    )) as Record<string, unknown>;
    expect(registration.userId).toBe("bob");
    expect(registration.activeId).toBe(upcoming.id);
  });

  // ── P1-03: notification fan-out is transactionally tied to the delete ──
  function racingBatch(before: () => void): GQLContext["env"]["DB"] {
    return {
      ...fixture.d1,
      batch: async (statements: Parameters<typeof fixture.d1.batch>[0]) => {
        before();
        return fixture.d1.batch(statements);
      },
    } as unknown as GQLContext["env"]["DB"];
  }

  async function notificationsOf(userId: string, type: string) {
    const rows = (await myNotifications(
      null,
      { offset: 0, limit: 50 },
      context({ userId }),
    )) as Array<Record<string, unknown>>;
    return rows.filter((row) => row.type === type);
  }

  it("26 | notifies players who register between the roster read and the cancel", async () => {
    const active = await createBoard({ maxPlayers: 5 });
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    const d1 = racingBatch(() => {
      fixture.sqlite
        .prepare(
          `INSERT INTO active_registrations(id, active_id, user_id, is_watching, create_at)
           VALUES ('race-reg', ?, 'carol', 0, ?)`,
        )
        .run(active.id, Date.now());
    });

    await remove(
      null,
      { id: active.id },
      context({ userId: "staff", role: "staff", d1 }),
    );

    expect(await notificationsOf("bob", "ACTIVE_CANCELLED")).toHaveLength(1);
    expect(await notificationsOf("carol", "ACTIVE_CANCELLED")).toHaveLength(1);
    // The creator is a registrant and is not the operator, so gets one too.
    expect(await notificationsOf("alice", "ACTIVE_CANCELLED")).toHaveLength(1);
  });

  it("27 | a rejected cancellation writes no notifications", async () => {
    const active = await createBoard({ maxPlayers: 4 });
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    await expect(
      remove(null, { id: active.id }, context()),
    ).rejects.toThrow("已有 1 人报名");
    expect(await notificationsOf("bob", "ACTIVE_CANCELLED")).toHaveLength(0);
    const stillThere = (await mine(null, {}, context())) as unknown[];
    expect(stillThere).toHaveLength(1);
  });

  it("28 | batch cancel notifies the creator and every participant", async () => {
    const active = await createBoard({ maxPlayers: 4 });
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    await batchRemove(
      null,
      { ids: [active.id] },
      context({ userId: "staff", role: "staff" }),
    );
    expect(await notificationsOf("alice", "ACTIVE_CANCELLED")).toHaveLength(1);
    expect(await notificationsOf("bob", "ACTIVE_CANCELLED")).toHaveLength(1);
  });

  it("29 | important edits notify registrations added after the read", async () => {
    const active = await createBoard({ maxPlayers: 5 });
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    const d1 = racingBatch(() => {
      fixture.sqlite
        .prepare(
          `INSERT INTO active_registrations(id, active_id, user_id, is_watching, create_at)
           VALUES ('race-edit', ?, 'carol', 0, ?)`,
        )
        .run(active.id, Date.now());
    });

    await update(
      null,
      { input: { id: active.id, date: future(9) } },
      context({ d1 }),
    );

    expect(await notificationsOf("bob", "ACTIVE_UPDATED")).toHaveLength(1);
    expect(await notificationsOf("carol", "ACTIVE_UPDATED")).toHaveLength(1);
    expect(await notificationsOf("alice", "ACTIVE_UPDATED")).toHaveLength(0);
  });

  // ── P2-01: hidden state is part of the update predicate ────────────────
  it("30 | an edit that races a takedown is rejected without side effects", async () => {
    const active = await createBoard();
    const d1 = racingBatch(() => {
      fixture.sqlite
        .prepare("UPDATE actives SET hidden_at = ? WHERE id = ?")
        .run(Date.now(), active.id);
    });
    await expect(
      update(null, { input: { id: active.id, title: "hijack" } }, context({ d1 })),
    ).rejects.toThrow("约局不存在或已下架");
    const row = fixture.sqlite
      .prepare("SELECT title FROM actives WHERE id = ?")
      .get(active.id) as { title: string };
    expect(row.title).toBe("周五晚《阿瓦隆》新手局");
  });

  // ── P1-05: cursor pagination and parameter limits ──────────────────────
  it("31 | pages actives with the legacy numeric cursor", async () => {
    const insert = fixture.sqlite.prepare(
      `INSERT INTO actives(id, creator_id, title, date, time, max_players, game_kind, is_game, is_system_recommended, create_at, update_at)
       VALUES (?, 'alice', ?, ?, '19:00', 6, 'board', 1, 0, 0, 0)`,
    );
    for (let i = 0; i < 25; i++) {
      insert.run(`page-${String(i).padStart(2, "0")}`, `page ${i}`, future(1));
    }

    const first = (await list(
      null,
      { input: { pagination: { limit: 10 } } },
      context(),
    )) as {
      items: Array<Record<string, unknown>>;
      pageInfo: { nextCursor: string | null; hasMore: boolean; offset: number };
    };
    expect(first.items).toHaveLength(10);
    expect(first.pageInfo.nextCursor).toBe("10");
    expect(first.pageInfo.hasMore).toBe(true);

    const second = (await list(
      null,
      { input: { pagination: { cursor: "10", limit: 10 } } },
      context(),
    )) as typeof first;
    expect(second.items).toHaveLength(10);
    expect(second.pageInfo.offset).toBe(10);
    expect(second.pageInfo.nextCursor).toBe("20");
    const firstIds = new Set(first.items.map((item) => item.id));
    expect(second.items.some((item) => firstIds.has(item.id))).toBe(false);

    const last = (await list(
      null,
      { input: { pagination: { cursor: "20", limit: 10 } } },
      context(),
    )) as typeof first;
    expect(last.items).toHaveLength(5);
    expect(last.pageInfo.hasMore).toBe(false);
    expect(last.pageInfo.nextCursor).toBeNull();

    // An explicit offset wins over the cursor.
    const offsetWins = (await list(
      null,
      { input: { pagination: { cursor: "20", offset: 0, limit: 10 } } },
      context(),
    )) as typeof first;
    expect(offsetWins.pageInfo.offset).toBe(0);
    expect(offsetWins.items.map((item) => item.id)).toEqual(
      first.items.map((item) => item.id),
    );

    // The miniapp's offset protocol returns the same page as the cursor.
    const viaOffset = (await list(
      null,
      { input: { pagination: { offset: 10, limit: 10 } } },
      context(),
    )) as typeof first;
    expect(viaOffset.items.map((item) => item.id)).toEqual(
      second.items.map((item) => item.id),
    );

    await expect(
      list(null, { input: { pagination: { cursor: "abc" } } }, context()),
    ).rejects.toThrow("分页游标无效");
  });

  it("32 | marking 100 notifications read stays inside D1 parameter limits", async () => {
    const insert = fixture.sqlite.prepare(
      `INSERT INTO user_notifications(id, user_id, type, title, create_at)
       VALUES (?, 'alice', 'ACTIVE_JOIN', 'n', ?)`,
    );
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `notif-${i}`;
      ids.push(id);
      insert.run(id, Date.now());
    }
    await markRead(null, { ids }, context());
    expect(await unreadCount(null, {}, context())).toBe(0);
  });

  // ── P2-07: participant roster access control ──────────────────────────
  it("33 | only the group and staff can read participant UIDs", async () => {
    const active = await createBoard({ maxPlayers: 4 });
    await join(
      null,
      { input: { activeId: active.id } },
      context({ userId: "bob" }),
    );
    await expect(
      participants(null, { activeId: active.id }, context({ userId: "outsider" })),
    ).rejects.toThrow("参与者");
    const rows = (await participants(
      null,
      { activeId: active.id },
      context({ userId: "bob" }),
    )) as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.userId).sort()).toEqual(["alice", "bob"]);
    const staffRows = (await participants(
      null,
      { activeId: active.id },
      context({ userId: "staff", role: "staff" }),
    )) as Array<Record<string, unknown>>;
    expect(staffRows).toHaveLength(2);

    await hide(
      null,
      { id: active.id },
      context({ userId: "staff", role: "staff" }),
    );
    await expect(
      participants(null, { activeId: active.id }, context({ userId: "bob" })),
    ).rejects.toThrow("约局不存在或已下架");
  });

  // ── D1 batch atomicity for creator auto-registration ──────────────────
  it("34 | rolls back the new active when the creator registration fails", async () => {
    fixture.sqlite.exec(
      `CREATE TRIGGER fail_creator_registration
       BEFORE INSERT ON active_registrations
       WHEN NEW.user_id = 'carol'
       BEGIN SELECT RAISE(ABORT, 'registration failed'); END;`,
    );
    await expect(
      create(null, { input: boardInput({ title: "rollback" }) }, context({ userId: "carol" })),
    ).rejects.toThrow();
    const count = fixture.sqlite
      .prepare("SELECT COUNT(*) AS n FROM actives WHERE creator_id = 'carol'")
      .get() as { n: number };
    expect(count.n).toBe(0);
  });

  // ── P2-09: date-range bounds are calendar dates ───────────────────────
  it("35 | the week range keeps its last day", async () => {
    const insert = fixture.sqlite.prepare(
      `INSERT INTO actives(id, creator_id, title, date, time, max_players, game_kind, is_game, is_system_recommended, create_at, update_at)
       VALUES (?, 'alice', ?, ?, '19:00', 6, 'board', 1, 0, 0, 0)`,
    );
    insert.run("week-edge", "week edge", future(7));
    insert.run("week-out", "week out", future(8));
    const page = (await list(
      null,
      { input: { dateRange: "WEEK", pagination: { limit: 50 } } },
      context(),
    )) as { items: Array<Record<string, unknown>> };
    const ids = page.items.map((item) => item.id);
    expect(ids).toContain("week-edge");
    expect(ids).not.toContain("week-out");
  });

  // ── P2-03: source filter uses an EXISTS subquery ──────────────────────
  it("36 | filters official and player actives without prefetching staff ids", async () => {
    const managed = activesResolvers.Query
      .managedActives as unknown as Resolver;
    const player = await createBoard({ title: "player group" });
    const official = (await create(
      null,
      { input: boardInput({ title: "official group" }) },
      context({ userId: "staff", role: "staff" }),
    )) as unknown as { id: string };
    const staff = context({ userId: "staff", role: "staff" });

    const officialRows = (await managed(
      null,
      { filter: { source: "official" } },
      staff,
    )) as Array<Record<string, unknown>>;
    expect(officialRows.map((row) => row.id)).toEqual([official.id]);

    const playerRows = (await managed(
      null,
      { filter: { source: "player" } },
      staff,
    )) as Array<Record<string, unknown>>;
    expect(playerRows.map((row) => row.id)).toEqual([player.id]);
  });

  // ── D1 parameter budget for the whole batch ────────────────────────────
  it("37 | cancels a full 100-id batch in one transaction", async () => {
    const insertActive = fixture.sqlite.prepare(
      `INSERT INTO actives(id, creator_id, title, date, time, max_players, game_kind, is_game, is_system_recommended, create_at, update_at)
       VALUES (?, 'alice', ?, ?, '19:00', 6, 'board', 1, 0, 0, 0)`,
    );
    const insertRegistration = fixture.sqlite.prepare(
      `INSERT INTO active_registrations(id, active_id, user_id, is_watching, create_at)
       VALUES (?, ?, 'bob', 0, 0)`,
    );
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `batch-${i}`;
      ids.push(id);
      insertActive.run(id, id, future(1));
      insertRegistration.run(`reg-${id}`, id);
    }

    await batchRemove(
      null,
      { ids },
      context({ userId: "staff", role: "staff" }),
    );

    const notifications = fixture.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM user_notifications WHERE user_id = 'bob' AND type = 'ACTIVE_CANCELLED'",
      )
      .get() as { n: number };
    expect(notifications.n).toBe(100);
    const remaining = fixture.sqlite
      .prepare("SELECT COUNT(*) AS n FROM actives")
      .get() as { n: number };
    expect(remaining.n).toBe(0);
  });

  // ── Concurrent joins against the conditional insert ────────────────────
  it("38 | concurrent duplicate joins write one registration", async () => {
    const active = await createBoard({ maxPlayers: 4 });
    const results = await Promise.allSettled([
      join(
        null,
        { input: { activeId: active.id } },
        context({ userId: "bob" }),
      ),
      join(
        null,
        { input: { activeId: active.id } },
        context({ userId: "bob" }),
      ),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(String(rejected?.reason)).toContain("已经报过名");
    const count = fixture.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM active_registrations WHERE active_id = ? AND user_id = 'bob'",
      )
      .get(active.id) as { n: number };
    expect(count.n).toBe(1);
  });

  it("39 | concurrent joins never oversell the last seat", async () => {
    const active = await createBoard({ maxPlayers: 2 });
    const results = await Promise.allSettled([
      join(
        null,
        { input: { activeId: active.id } },
        context({ userId: "bob" }),
      ),
      join(
        null,
        { input: { activeId: active.id } },
        context({ userId: "carol" }),
      ),
      join(
        null,
        { input: { activeId: active.id } },
        context({ userId: "dave" }),
      ),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const count = fixture.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM active_registrations WHERE active_id = ? AND is_watching = 0",
      )
      .get(active.id) as { n: number };
    expect(count.n).toBe(2);
  });
});
