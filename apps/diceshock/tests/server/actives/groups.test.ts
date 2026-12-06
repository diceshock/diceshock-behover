import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GQLContext } from "@/server/graphql/context";
import { activesResolvers } from "@/server/graphql/resolvers/actives";
import { notificationResolvers } from "@/server/graphql/resolvers/notifications";
import { createActiveDatabase } from "./database";

let fixture: ReturnType<typeof createActiveDatabase>;
beforeEach(() => {
  fixture = createActiveDatabase();
});
afterEach(() => fixture.sqlite.close());

type CtxOptions = { userId?: string | null; role?: string };

function context({
  userId = "alice",
  role = "customer",
}: CtxOptions = {}): GQLContext {
  return {
    db: fixture.db,
    role,
    userId,
    preferredStoreId: null,
    env: { DB: fixture.d1 } as unknown as GQLContext["env"],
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
const myNotifications = notificationResolvers.Query
  .myNotifications as unknown as Resolver;
const unreadCount = notificationResolvers.Query
  .notificationUnreadCount as unknown as Resolver;
const markRead = notificationResolvers.Mutation
  .markNotificationsRead as unknown as Resolver;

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
  )) as Record<string, unknown>;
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

  it("5 | limits players to three upcoming groups", async () => {
    await createBoard({ title: "A" });
    await createBoard({ title: "B", date: future(8) });
    await createBoard({ title: "C", date: future(9) });
    await expect(createBoard({ title: "D", date: future(10) })).rejects.toThrow(
      "同时最多",
    );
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
    expect(playerCreator.nickname).toBe("Alice");
    expect(playerCreator).not.toHaveProperty("role");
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
});
