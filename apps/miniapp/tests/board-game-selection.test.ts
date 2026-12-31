import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BoardGamesDocument,
  StoresDocument,
} from "../src/graphql/__generated__/operations";
import { expireSession, saveToken } from "../src/services/client";

type RequestOptions = {
  data: {
    query?: string;
    variables?: {
      input?: {
        storeId?: string;
        searchWords?: string;
        numOfPlayers?: number;
        pagination?: { offset?: number; limit?: number };
      };
    };
  };
  fail?: () => void;
  success: (result: { statusCode: number; data: unknown }) => void;
};

const { wx, Page } = vi.hoisted(() => {
  const wx = {
    getStorageSync: vi.fn(),
    setStorageSync: vi.fn(),
    removeStorageSync: vi.fn(),
    request: vi.fn(),
    navigateTo: vi.fn(),
    navigateBack: vi.fn(),
    redirectTo: vi.fn(),
    stopPullDownRefresh: vi.fn(),
  };
  const Page = vi.fn();
  Object.assign(
    globalThis,
    { wx, Page },
    {
      __API_ORIGIN__: "https://example.test",
      __STORE_MEDIA__: {},
      __SESSION_STORAGE_KEY__: "diceshock-miniapp-session",
    },
  );
  return { wx, Page };
});

const storage = new Map<string, string>();
let activeTemplate: Record<string, unknown> | undefined;
let gamesTemplate: Record<string, unknown> | undefined;
const PICK_STORAGE = "pending-board-game";

type ActivePage = {
  data: Record<string, unknown> & {
    editingId: string;
    title: string;
    boardGameId: string;
    boardGameName: string;
    boardGameCover: string;
    stores: { id: string; name: string }[];
    error: string;
  };
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  onUnload: () => void;
  chooseGame: () => void;
  field: (e: {
    detail: { value: string };
    currentTarget: { dataset: { key: string } };
  }) => void;
};

type GamesPage = {
  data: Record<string, unknown> & {
    error: string;
    storeId: string;
    storeChips: { id: string; name: string }[];
    games: unknown[];
    busy: boolean;
    hasMore: boolean;
    search: string;
    player: string;
  };
  pickSource: string;
  storeState: "idle" | "loading" | "ready" | "failed";
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  onUnload: () => void;
  onPullDownRefresh: () => void;
  ensureStores: () => Promise<void>;
  setData: (patch: Record<string, unknown>) => void;
  load: (append: boolean) => Promise<void>;
  more: () => void | Promise<void>;
  inputSearch: (e: { detail: { value: string } }) => void;
  clearSearch: () => void;
  search: () => void | Promise<void>;
  pickPlayer: (e: { currentTarget: { dataset: { key: string } } }) => void;
  pickStore: (e: { currentTarget: { dataset: { id: string } } }) => void;
  open: (e: {
    currentTarget: {
      dataset: { id: string; name: string; cover: string };
    };
  }) => void;
};

function findTemplate(kind: "active" | "games") {
  for (const call of [...Page.mock.calls].reverse()) {
    const options = call[0] as { data?: Record<string, unknown> } | undefined;
    if (!options?.data) continue;
    if (
      kind === "active" &&
      "editingId" in options.data &&
      "maxPlayers" in options.data
    )
      return call[0] as Record<string, unknown>;
    if (kind === "games" && "pickMode" in options.data)
      return call[0] as Record<string, unknown>;
  }
  throw new Error(`template ${kind} missing`);
}

async function ensureTemplates() {
  if (!activeTemplate || !gamesTemplate) {
    await import("../src/pages/active-edit/index");
    await import("../src/pages/games/index");
    activeTemplate = findTemplate("active");
    gamesTemplate = findTemplate("games");
  }
}

function clonePage<T>(template: Record<string, unknown>): T {
  const options = template as Record<string, unknown> & {
    data: Record<string, unknown>;
  };
  const page = {
    ...options,
    data: structuredClone(options.data),
    disposed: false,
    setData(patch: Record<string, unknown>) {
      Object.assign(this.data, patch);
    },
  };
  for (const [key, value] of Object.entries(options)) {
    if (typeof value === "function")
      (page as Record<string, unknown>)[key] = value.bind(page);
  }
  return page as unknown as T;
}

async function loadActivePage() {
  await ensureTemplates();
  return clonePage<ActivePage>(activeTemplate as Record<string, unknown>);
}

async function loadGamesPage() {
  await ensureTemplates();
  return clonePage<GamesPage>(gamesTemplate as Record<string, unknown>);
}

beforeEach(() => {
  vi.clearAllMocks();
  storage.clear();
  wx.getStorageSync.mockImplementation((key: string) => storage.get(key) ?? "");
  wx.setStorageSync.mockImplementation((key: string, value: string) =>
    storage.set(key, value),
  );
  wx.removeStorageSync.mockImplementation((key: string) => storage.delete(key));
  wx.request.mockImplementation((options: RequestOptions) => {
    if (options.data.query === StoresDocument.toString()) {
      options.success({
        statusCode: 200,
        data: {
          data: {
            trpgStores: [
              { id: "store-a", name: "验收门店甲" },
              { id: "store-b", name: "验收门店乙" },
            ],
          },
        },
      });
      return;
    }
    throw new Error("unexpected request");
  });
  wx.navigateTo.mockImplementation(() => {});
  wx.navigateBack.mockImplementation(() => {});
  wx.redirectTo.mockImplementation(() => {});
});

function editTitle(active: ActivePage, title: string) {
  active.field({
    currentTarget: { dataset: { key: "title" } },
    detail: { value: title },
  });
}

async function setupActive() {
  saveToken("token-A");
  const active = await loadActivePage();
  active.onLoad({});
  active.onShow();
  await vi.waitFor(() => expect(active.data.stores).toHaveLength(3));
  editTitle(active, "周五桌游局");
  return active;
}

async function pickFor(active: ActivePage) {
  active.chooseGame();
  const navigation = wx.navigateTo.mock.calls.at(-1)?.[0] as {
    url: string;
  };
  const source =
    new URL(navigation.url, "https://example.test").searchParams.get(
      "pickSource",
    ) ?? "";
  const games = await loadGamesPage();
  games.onLoad({ pick: "1", storeId: "store-a", pickSource: source });
  games.open({
    currentTarget: { dataset: { id: "game-1", name: "阿瓦隆", cover: "" } },
  });
  return { games, source };
}

function failRemoveForPendingPick() {
  const original = wx.removeStorageSync.getMockImplementation();
  wx.removeStorageSync.mockImplementation((key: string) => {
    if (key === PICK_STORAGE) throw new Error("cache remove failed");
    return original?.(key);
  });
}

const STORE_PREF_STORAGE = "board-game-store";

function respondGamesRequests() {
  wx.request.mockImplementation((options: RequestOptions) => {
    const query = options.data.query ?? "";
    if (query === StoresDocument.toString()) {
      options.success({
        statusCode: 200,
        data: {
          data: {
            trpgStores: [
              { id: "store-a", name: "验收门店甲" },
              { id: "store-b", name: "验收门店乙" },
            ],
          },
        },
      });
      return;
    }
    if (query === BoardGamesDocument.toString()) {
      const storeId = options.data.variables?.input?.storeId ?? "";
      options.success({
        statusCode: 200,
        data: {
          data: {
            ownedBoardGames: [
              {
                id: `game-${storeId}`,
                schName: storeId === "store-b" ? "卡坦岛乙" : "卡坦岛甲",
                engName: "",
                playerNum: "[2,3,4]",
                bestPlayerNum: "[3]",
                coverUrl: null,
                gstoneRating: null,
                stock: 1,
              },
            ],
          },
        },
      });
      return;
    }
    throw new Error("unexpected request");
  });
}

function respondStores(options: RequestOptions) {
  options.success({
    statusCode: 200,
    data: {
      data: {
        trpgStores: [
          { id: "store-a", name: "验收门店甲" },
          { id: "store-b", name: "验收门店乙" },
          { id: "store-c", name: "验收门店丙" },
        ],
      },
    },
  });
}

function respondStoreList(options: RequestOptions, ids: string[]) {
  options.success({
    statusCode: 200,
    data: {
      data: {
        trpgStores: ids.map((id) => ({ id, name: `门店${id}` })),
      },
    },
  });
}

function respondBoard(options: RequestOptions, names: string[]) {
  options.success({
    statusCode: 200,
    data: {
      data: {
        ownedBoardGames: names.map((name, index) => ({
          id: `${name}-${index}`,
          schName: name,
          engName: "",
          playerNum: "[2,3,4]",
          bestPlayerNum: "[3]",
          coverUrl: null,
          gstoneRating: null,
          stock: 1,
        })),
      },
    },
  });
}

function boardNames(games: GamesPage) {
  return (games.data.games as { name: string }[]).map((game) => game.name);
}

async function startGamesWithHeldLoads(preferenceFailures = false) {
  saveToken("token-A");
  if (preferenceFailures) {
    failPreferenceRead();
    failPreferenceWrite();
  }
  const boardRequests: RequestOptions[] = [];
  wx.request.mockImplementation((options: RequestOptions) => {
    const query = options.data.query ?? "";
    if (query === StoresDocument.toString()) {
      respondStores(options);
      return;
    }
    if (query === BoardGamesDocument.toString()) {
      boardRequests.push(options);
      return;
    }
    throw new Error("unexpected request");
  });
  const games = await loadGamesPage();
  games.onLoad({});
  games.onShow();
  await vi.waitFor(() => expect(games.data.storeChips).toHaveLength(3));
  await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
  return { games, boardRequests };
}

async function loadGamesWithHeldStoreAndBoardRequests() {
  const storeRequests: RequestOptions[] = [];
  const boardRequests: RequestOptions[] = [];
  wx.request.mockImplementation((options: RequestOptions) => {
    const query = options.data.query ?? "";
    if (query === StoresDocument.toString()) {
      storeRequests.push(options);
      return;
    }
    if (query === BoardGamesDocument.toString()) {
      boardRequests.push(options);
      return;
    }
    throw new Error("unexpected request");
  });
  const games = await loadGamesPage();
  return { games, storeRequests, boardRequests };
}

function failPreferenceRead() {
  const original = wx.getStorageSync.getMockImplementation() as
    | ((key: string) => string)
    | undefined;
  wx.getStorageSync.mockImplementation((key: string) => {
    if (key === STORE_PREF_STORAGE) throw new Error("preference read failed");
    return original ? original(key) : "";
  });
}

function failPreferenceWrite() {
  const original = wx.setStorageSync.getMockImplementation() as
    | ((key: string, value: string) => void)
    | undefined;
  wx.setStorageSync.mockImplementation((key: string, value: string) => {
    if (key === STORE_PREF_STORAGE) throw new Error("preference write failed");
    original?.(key, value);
  });
}

describe("pending board game selection ownership", () => {
  it("keeps a same-session selection without storing the raw token", async () => {
    const active = await setupActive();
    const { games, source } = await pickFor(active);
    expect(source).not.toBe("");
    const cached = storage.get(PICK_STORAGE) ?? "";
    expect(cached).not.toBe("");
    expect(cached).not.toContain("token-A");
    expect(JSON.parse(cached)).toMatchObject({
      id: "game-1",
      name: "阿瓦隆",
      source,
    });

    active.onShow();
    await vi.waitFor(() => expect(active.data.boardGameName).toBe("阿瓦隆"));
    expect(active.data.boardGameId).toBe("game-1");
    expect(active.data.title).toBe("周五桌游局");
    expect(storage.has(PICK_STORAGE)).toBe(false);
    games.onUnload();
    active.onUnload();
  });

  it("discards A's pending selection after expiry and B login", async () => {
    const active = await setupActive();
    await pickFor(active);
    expect(storage.has(PICK_STORAGE)).toBe(true);

    expireSession();
    expect(storage.has(PICK_STORAGE)).toBe(false);
    saveToken("token-B");
    active.onShow();
    await vi.waitFor(() => expect(active.data.stores).toHaveLength(3));
    expect(active.data.boardGameId).toBe("");
    expect(active.data.boardGameName).toBe("");
    expect(active.data.title).toBe("");
    active.onUnload();
  });

  it("discards A's pending selection on a direct switch to B", async () => {
    const active = await setupActive();
    await pickFor(active);
    expect(storage.has(PICK_STORAGE)).toBe(true);
    saveToken("token-B");
    active.onShow();
    await vi.waitFor(() => expect(active.data.stores).toHaveLength(3));
    expect(storage.has(PICK_STORAGE)).toBe(false);
    expect(active.data.boardGameId).toBe("");
    expect(active.data.boardGameName).toBe("");
    expect(active.data.title).toBe("");
    active.onUnload();
  });

  it("does not cache a picker result after the session has expired", async () => {
    const active = await setupActive();
    active.chooseGame();
    const navigation = wx.navigateTo.mock.calls.at(-1)?.[0] as { url: string };
    const source =
      new URL(navigation.url, "https://example.test").searchParams.get(
        "pickSource",
      ) ?? "";
    expect(source).not.toBe("");

    expireSession();
    const games = await loadGamesPage();
    games.onLoad({ pick: "1", storeId: "store-a", pickSource: source });
    games.open({
      currentTarget: { dataset: { id: "game-1", name: "阿瓦隆", cover: "" } },
    });
    expect(games.data.error).not.toBe("");
    expect(storage.has(PICK_STORAGE)).toBe(false);

    saveToken("token-B");
    active.onShow();
    await vi.waitFor(() => expect(active.data.stores).toHaveLength(3));
    expect(active.data.boardGameId).toBe("");
    expect(active.data.boardGameName).toBe("");
    games.onUnload();
    active.onUnload();
  });

  it("removes the pending selection when the edit page is destroyed", async () => {
    const active = await setupActive();
    await pickFor(active);
    expect(storage.has(PICK_STORAGE)).toBe(true);
    active.onUnload();
    expect(storage.has(PICK_STORAGE)).toBe(false);

    const fresh = await loadActivePage();
    fresh.onLoad({});
    fresh.onShow();
    await vi.waitFor(() => expect(fresh.data.stores).toHaveLength(3));
    expect(fresh.data.boardGameId).toBe("");
    expect(fresh.data.boardGameName).toBe("");
    fresh.onUnload();
  });

  it("reports a cache write failure without navigating back or storing a selection", async () => {
    const active = await setupActive();
    active.chooseGame();
    const navigation = wx.navigateTo.mock.calls.at(-1)?.[0] as { url: string };
    const source =
      new URL(navigation.url, "https://example.test").searchParams.get(
        "pickSource",
      ) ?? "";
    const games = await loadGamesPage();
    games.onLoad({ pick: "1", storeId: "store-a", pickSource: source });
    const originalSet = wx.setStorageSync.getMockImplementation() as
      | ((key: string, value: string) => void)
      | undefined;
    wx.setStorageSync.mockImplementation((key: string, value: string) => {
      if (key === PICK_STORAGE) throw new Error("cache write failed");
      originalSet?.(key, value);
    });
    expect(() =>
      games.open({
        currentTarget: {
          dataset: { id: "game-1", name: "阿瓦隆", cover: "" },
        },
      }),
    ).not.toThrow();
    expect(games.data.error).not.toBe("");
    expect(wx.navigateBack).not.toHaveBeenCalled();
    expect(storage.has(PICK_STORAGE)).toBe(false);
    games.onUnload();
    active.onUnload();
  });

  it("clears A's draft even when cache deletion fails and never gives A's game to B", async () => {
    const active = await setupActive();
    const { games } = await pickFor(active);
    expect(storage.has(PICK_STORAGE)).toBe(true);
    failRemoveForPendingPick();
    expect(() => expireSession()).not.toThrow();
    expect(active.data.title).toBe("");
    expect(active.data.boardGameId).toBe("");
    expect(games.pickSource).toBe("");
    expect(storage.has(PICK_STORAGE)).toBe(true);

    saveToken("token-B");
    active.onShow();
    await vi.waitFor(() => expect(active.data.stores).toHaveLength(3));
    expect(active.data.title).toBe("");
    expect(active.data.boardGameId).toBe("");
    expect(active.data.boardGameName).toBe("");
    active.onUnload();
    games.onUnload();
  });

  it("treats a pending cache read failure as no selection and still initializes", async () => {
    const active = await setupActive();
    const requestCallsBefore = wx.request.mock.calls.length;
    const originalGet = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === PICK_STORAGE) throw new Error("cache read failed");
      return originalGet ? originalGet(key) : "";
    });
    active.onShow();
    await vi.waitFor(() =>
      expect(wx.request.mock.calls.length).toBeGreaterThan(requestCallsBefore),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(active.data.title).toBe("周五桌游局");
    expect(active.data.error).toBe("");
    active.onUnload();
  });

  it("tolerates cache cleanup failure during unload and does not accept the stale pick later", async () => {
    const active = await setupActive();
    await pickFor(active);
    expect(storage.has(PICK_STORAGE)).toBe(true);
    failRemoveForPendingPick();
    expect(() => active.onUnload()).not.toThrow();
    expect(storage.has(PICK_STORAGE)).toBe(true);

    const fresh = await loadActivePage();
    fresh.onLoad({});
    fresh.onShow();
    await vi.waitFor(() => expect(fresh.data.stores).toHaveLength(3));
    expect(fresh.data.boardGameId).toBe("");
    expect(fresh.data.boardGameName).toBe("");
    fresh.onUnload();
  });

  it("keeps route store onLoad when the board game preference read fails", async () => {
    saveToken("token-A");
    failPreferenceRead();
    const games = await loadGamesPage();
    expect(() => games.onLoad({ storeId: "store-b" })).not.toThrow();
    expect(games.data.storeId).toBe("store-b");
    games.onUnload();
  });

  it("loads available stores and games when the preference read fails", async () => {
    saveToken("token-A");
    respondGamesRequests();
    failPreferenceRead();
    const games = await loadGamesPage();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(games.data.storeChips).toHaveLength(2));
    await vi.waitFor(() => expect(games.data.games).toHaveLength(1));
    expect(games.data.storeId).toBe("store-a");
    expect(games.data.error).toBe("");
    expect((games.data.games as { name: string }[])[0].name).toBe("卡坦岛甲");
    games.onUnload();
  });

  it("still selects a store and loads games when the preference write fails", async () => {
    saveToken("token-A");
    respondGamesRequests();
    failPreferenceWrite();
    const games = await loadGamesPage();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(games.data.storeChips).toHaveLength(2));
    await vi.waitFor(() => expect(games.data.games).toHaveLength(1));
    expect(games.data.storeId).toBe("store-a");
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("switches stores and reloads games when the preference write fails in pickStore", async () => {
    saveToken("token-A");
    respondGamesRequests();
    const games = await loadGamesPage();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(games.data.storeChips).toHaveLength(2));
    await vi.waitFor(() => expect(games.data.games).toHaveLength(1));
    failPreferenceWrite();
    expect(() =>
      games.pickStore({ currentTarget: { dataset: { id: "store-b" } } }),
    ).not.toThrow();
    expect(games.data.storeId).toBe("store-b");
    await vi.waitFor(() =>
      expect((games.data.games as { name: string }[])[0]?.name).toBe(
        "卡坦岛乙",
      ),
    );
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("still browses board games when the preference cache is fully unavailable", async () => {
    saveToken("token-A");
    respondGamesRequests();
    failPreferenceRead();
    failPreferenceWrite();
    const games = await loadGamesPage();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(games.data.storeChips).toHaveLength(2));
    await vi.waitFor(() => expect(games.data.games).toHaveLength(1));
    expect(games.data.storeId).toBe("store-a");
    expect(games.data.error).toBe("");
    expect((games.data.games as { name: string }[])[0].name).toBe("卡坦岛甲");
    games.onUnload();
  });

  it("does not write an async store error after the games page is unloaded", async () => {
    saveToken("token-A");
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    const games = await loadGamesPage();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const before = JSON.stringify(games.data);
    games.onUnload();
    pending[0].success({
      statusCode: 500,
      data: { message: "门店加载失败" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(games.data.error).toBe("");
    expect(JSON.stringify(games.data)).toBe(before);
  });

  it("ignores an old store A response after switching to B while A is pending", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    expect(boardRequests[0].data.variables?.input?.storeId).toBe("store-a");
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    expect(games.data.storeId).toBe("store-b");
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input?.storeId).toBe("store-b");
    respondBoard(boardRequests[0], ["A-only"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardNames(games)).toEqual([]);
    expect(games.data.error).toBe("");
    respondBoard(boardRequests[1], ["B-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-only"]));
    expect(games.data.busy).toBe(false);
    games.onUnload();
  });

  it("loads only the latest of three rapid store switches", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    games.pickStore({ currentTarget: { dataset: { id: "store-c" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(
      boardRequests
        .slice(0, 3)
        .map((request) => request.data.variables?.input?.storeId),
    ).toEqual(["store-a", "store-b", "store-c"]);
    respondBoard(boardRequests[0], ["A-only"]);
    respondBoard(boardRequests[1], ["B-only"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardNames(games)).toEqual([]);
    respondBoard(boardRequests[2], ["C-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["C-only"]));
    expect(games.data.storeId).toBe("store-c");
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("uses the latest store, search and player filters after overlapping loads", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    games.inputSearch({ detail: { value: "策略" } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    games.pickPlayer({ currentTarget: { dataset: { key: "4" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(4));
    expect(boardRequests[3].data.variables?.input).toMatchObject({
      storeId: "store-b",
      searchWords: "策略",
      numOfPlayers: 4,
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[0], ["A"]);
    respondBoard(boardRequests[1], ["B"]);
    respondBoard(boardRequests[2], ["B-strategy"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardNames(games)).toEqual([]);
    respondBoard(boardRequests[3], ["B-strategy-4"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-strategy-4"]));
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("does not append an old store's load-more result to the new store", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-page-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    void games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      pagination: { offset: 20, limit: 20 },
    });
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      storeId: "store-b",
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[1], ["A-page-2"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardNames(games)).toEqual([]);
    respondBoard(boardRequests[2], ["B-page-1"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-page-1"]));
    expect(games.data.busy).toBe(false);
    games.onUnload();
  });

  it("ignores an old store's failed load when the new store succeeds", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[0].fail).toBeTypeOf("function");
    boardRequests[0].fail?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    respondBoard(boardRequests[1], ["B-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-only"]));
    expect(games.data.error).toBe("");
    expect(games.data.busy).toBe(false);
    games.onUnload();
  });

  it("still switches stores and loads the new store with preference cache failures", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads(true);
    expect(boardRequests[0].data.variables?.input?.storeId).toBe("store-a");
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    respondBoard(boardRequests[0], ["A-only"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    respondBoard(boardRequests[1], ["B-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-only"]));
    expect(games.data.storeId).toBe("store-b");
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("reuses an in-flight load for the same store and filters", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    const first = games.load(false);
    const second = games.load(false);
    expect(first).toBeInstanceOf(Promise);
    expect(second).toBe(first);
    expect(boardRequests).toHaveLength(1);
    respondBoard(boardRequests[0], ["A-only"]);
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["A-only"]));
    expect(games.data.busy).toBe(false);
    games.onUnload();
  });

  it("clears the search debounce and blocks UI writes after unload", async () => {
    saveToken("token-A");
    const games = await loadGamesPage();
    games.onLoad({ storeId: "store-a" });
    const writes: Record<string, unknown>[] = [];
    games.setData = (patch: Record<string, unknown>) => {
      writes.push(patch);
      Object.assign(games.data, patch);
    };
    const requestCallsBefore = wx.request.mock.calls.length;
    vi.useFakeTimers();
    try {
      games.inputSearch({ detail: { value: "策略" } });
      const writesAfterInput = writes.length;
      games.onUnload();
      vi.advanceTimersByTime(400);
      expect(wx.request.mock.calls.length).toBe(requestCallsBefore);
      expect(writes.length).toBe(writesAfterInput);
      expect(games.data.search).toBe("策略");
      games.search();
      void games.load(false);
      expect(wx.request.mock.calls.length).toBe(requestCallsBefore);
      expect(writes.length).toBe(writesAfterInput);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels multiple debounced search inputs when the page unloads", async () => {
    saveToken("token-A");
    const games = await loadGamesPage();
    games.onLoad({ storeId: "store-a" });
    const writes: Record<string, unknown>[] = [];
    games.setData = (patch: Record<string, unknown>) => {
      writes.push(patch);
      Object.assign(games.data, patch);
    };
    const requestCallsBefore = wx.request.mock.calls.length;
    vi.useFakeTimers();
    try {
      games.inputSearch({ detail: { value: "策" } });
      games.inputSearch({ detail: { value: "策略" } });
      games.inputSearch({ detail: { value: "策略游戏" } });
      const writesAfterInput = writes.length;
      games.onUnload();
      vi.advanceTimersByTime(1000);
      expect(wx.request.mock.calls.length).toBe(requestCallsBefore);
      expect(writes.length).toBe(writesAfterInput);
      expect(games.data.search).toBe("策略游戏");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not run a cleared debounce after clearSearch", async () => {
    saveToken("token-A");
    respondGamesRequests();
    const games = await loadGamesPage();
    games.onLoad({ storeId: "store-a" });
    await games.ensureStores();
    games.inputSearch({ detail: { value: "策略" } });
    games.clearSearch();
    const boardQueries = () =>
      wx.request.mock.calls.filter(
        (call) =>
          (call[0] as RequestOptions).data.query ===
          BoardGamesDocument.toString(),
      ).length;
    await vi.waitFor(() => expect(boardQueries()).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(boardQueries()).toBe(2);
    expect(games.data.search).toBe("");
    games.onUnload();
  });

  it("does not write UI when an in-flight board request succeeds after unload", async () => {
    saveToken("token-A");
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    const games = await loadGamesPage();
    games.onLoad({});
    const ready = games.ensureStores();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    respondStoreList(pending[0], ["store-a"]);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const before = JSON.stringify(games.data);
    games.onUnload();
    respondBoard(pending[1], ["late-success"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.stringify(games.data)).toBe(before);
    await ready;
  });

  it("does not write UI when an in-flight board request fails after unload", async () => {
    saveToken("token-A");
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    const games = await loadGamesPage();
    games.onLoad({});
    const ready = games.ensureStores();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    respondStoreList(pending[0], ["store-a"]);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const before = JSON.stringify(games.data);
    games.onUnload();
    pending[1].success({
      statusCode: 500,
      data: { message: "旧请求失败" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.stringify(games.data)).toBe(before);
    await ready;
  });

  it("keeps the newest store list when two ensureStores requests resolve out of order", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const first = games.ensureStores();
    const second = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], ["store-b"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    expect(boardRequests[0].data.variables?.input?.storeId).toBe("store-b");
    expect(games.data.storeId).toBe("store-b");
    respondBoard(boardRequests[0], ["B-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-only"]));
    respondStoreList(storeRequests[0], ["store-a"]);
    await Promise.all([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(games.data.storeId).toBe("store-b");
    expect(
      (games.data.storeChips as { id: string }[]).map((store) => store.id),
    ).toEqual(["store-b"]);
    expect(boardNames(games)).toEqual(["B-only"]);
    expect(boardRequests).toHaveLength(1);
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("keeps the new store when an older store list request fails", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const first = games.ensureStores();
    const second = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], ["store-b"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(boardRequests[0], ["B-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-only"]));
    storeRequests[0].success({
      statusCode: 500,
      data: { message: "旧门店列表失败" },
    });
    await Promise.all([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(games.data.storeId).toBe("store-b");
    expect(boardNames(games)).toEqual(["B-only"]);
    expect(boardRequests).toHaveLength(1);
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("clears the old inventory when stores change and the new store load fails", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const first = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], ["store-a", "store-b"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    expect(boardRequests[0].data.variables?.input?.storeId).toBe("store-a");
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.data.hasMore).toBe(true);
    await first;

    const refresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], ["store-b"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(games.data.storeId).toBe("store-b");
    expect(games.data.games).toEqual([]);
    expect(games.data.hasMore).toBe(false);
    boardRequests[1].success({
      statusCode: 500,
      data: { message: "B库存加载失败" },
    });
    await vi.waitFor(() => expect(games.data.error).toContain("B库存加载失败"));
    expect(games.data.games).toEqual([]);
    expect(games.data.hasMore).toBe(false);
    expect(games.data.storeId).toBe("store-b");
    await refresh;
    games.onUnload();
  });

  it("falls back to the shared web inventory when the store list becomes empty", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const first = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], ["store-a"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    await first;

    const refresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(games.data.storeId).toBe("");
    expect(games.data.storeChips).toEqual([]);
    expect(games.data.games).toEqual([]);
    expect(games.data.hasMore).toBe(false);
    expect(boardRequests[1].data.variables?.input?.storeId).toBeUndefined();
    expect(boardRequests[1].data.variables?.input?.pagination).toMatchObject({
      offset: 0,
      limit: 20,
    });
    respondBoard(boardRequests[1], ["Web-only"]);
    await refresh;
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Web-only"]));
    expect(games.data.busy).toBe(false);
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("loads the shared web inventory when there are no stores", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    expect(games.data.storeId).toBe("");
    expect(games.data.storeChips).toEqual([]);
    expect(games.data.error).toBe("");
    const input = boardRequests[0].data.variables?.input;
    expect(input).toMatchObject({
      pagination: { offset: 0, limit: 20 },
    });
    expect(input?.storeId).toBeUndefined();
    respondBoard(boardRequests[0], ["Catan", "Wingspan"]);
    await vi.waitFor(() =>
      expect(boardNames(games)).toEqual(["Catan", "Wingspan"]),
    );
    expect(games.data.busy).toBe(false);
    expect(games.data.hasMore).toBe(false);
    games.onUnload();
  });

  it("keeps search, player filters and pagination working for the shared web inventory", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const initial = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `Web-${index}`),
    );
    await initial;
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.data.hasMore).toBe(true);

    games.inputSearch({ detail: { value: "卡坦" } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2), {
      timeout: 1500,
    });
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      searchWords: "卡坦",
      pagination: { offset: 0, limit: 20 },
    });
    expect(boardRequests[1].data.variables?.input?.storeId).toBeUndefined();
    respondBoard(
      boardRequests[1],
      Array.from({ length: 20 }, (_, index) => `Search-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)[0]).toBe("Search-0"));
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));

    games.pickPlayer({ currentTarget: { dataset: { key: "4" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      searchWords: "卡坦",
      numOfPlayers: 4,
      pagination: { offset: 0, limit: 20 },
    });
    expect(boardRequests[2].data.variables?.input?.storeId).toBeUndefined();
    respondBoard(
      boardRequests[2],
      Array.from({ length: 20 }, (_, index) => `Player-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)[0]).toBe("Player-0"));
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));

    games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(4));
    expect(boardRequests[3].data.variables?.input).toMatchObject({
      searchWords: "卡坦",
      numOfPlayers: 4,
      pagination: { offset: 20, limit: 20 },
    });
    expect(boardRequests[3].data.variables?.input?.storeId).toBeUndefined();
    respondBoard(boardRequests[3], ["Player-20"]);
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(21));
    expect(games.data.hasMore).toBe(false);
    games.onUnload();
  });

  it("allows picking from the shared web inventory when there are no stores", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({ pick: "1", storeId: "store-a", pickSource: "source-1" });
    games.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    expect(boardRequests[0].data.variables?.input?.storeId).toBeUndefined();
    respondBoard(boardRequests[0], ["Catan"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Catan"]));
    games.open({
      currentTarget: {
        dataset: { id: "Catan-0", name: "Catan", cover: "" },
      },
    });
    expect(wx.navigateBack).toHaveBeenCalled();
    const selected = JSON.parse(storage.get(PICK_STORAGE) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(selected).toMatchObject({
      id: "Catan-0",
      name: "Catan",
      source: "source-1",
    });
    games.onUnload();
  });

  it("does not query the global library while the first store request is still pending", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    expect(games.storeState).toBe("loading");
    expect(boardRequests).toHaveLength(0);
    games.pickPlayer({ currentTarget: { dataset: { key: "3" } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(0);
    expect(games.data.player).toBe("3");
    expect(games.data.busy).toBe(false);
    respondStoreList(storeRequests[0], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    expect(boardRequests[0].data.variables?.input).toMatchObject({
      numOfPlayers: 3,
      pagination: { offset: 0, limit: 20 },
    });
    expect(boardRequests[0].data.variables?.input?.storeId).toBeUndefined();
    respondBoard(boardRequests[0], ["Group-3"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Group-3"]));
    expect(games.storeState).toBe("ready");
    games.onUnload();
  });

  it("keeps a keyword entered while the first store lookup is pending and searches after resolution", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    games.inputSearch({ detail: { value: "卡坦" } });
    expect(games.data.search).toBe("卡坦");
    games.search();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(0);
    expect(games.data.games).toEqual([]);
    expect(games.data.busy).toBe(false);
    respondStoreList(storeRequests[0], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1), {
      timeout: 1500,
    });
    expect(boardRequests[0].data.variables?.input).toMatchObject({
      searchWords: "卡坦",
      pagination: { offset: 0, limit: 20 },
    });
    expect(boardRequests[0].data.variables?.input?.storeId).toBeUndefined();
    respondBoard(boardRequests[0], ["Catan"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Catan"]));
    await new Promise((resolve) => setTimeout(resolve, 420));
    expect(boardRequests).toHaveLength(1);
    games.onUnload();
  });

  it("does not query the global library when the first store lookup fails", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    games.pickPlayer({ currentTarget: { dataset: { key: "4" } } });
    storeRequests[0].success({
      statusCode: 500,
      data: { message: "门店列表失败" },
    });
    await vi.waitFor(() => expect(games.data.error).toContain("门店列表失败"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(0);
    expect(games.data.games).toEqual([]);
    expect(games.data.hasMore).toBe(false);
    expect(games.data.busy).toBe(false);
    expect(games.storeState).toBe("failed");
    games.inputSearch({ detail: { value: "卡坦" } });
    games.search();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(0);
    expect(games.data.games).toEqual([]);
    games.onUnload();
  });

  it("retries a failed store lookup and loads the global library with the latest filters", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    storeRequests[0].success({
      statusCode: 500,
      data: { message: "门店列表失败" },
    });
    await vi.waitFor(() => expect(games.data.error).toContain("门店列表失败"));
    games.pickPlayer({ currentTarget: { dataset: { key: "4" } } });
    games.inputSearch({ detail: { value: "卡坦" } });
    games.search();
    expect(boardRequests).toHaveLength(0);
    games.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    expect(games.storeState).toBe("loading");
    respondStoreList(storeRequests[1], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    expect(boardRequests[0].data.variables?.input).toMatchObject({
      searchWords: "卡坦",
      numOfPlayers: 4,
      pagination: { offset: 0, limit: 20 },
    });
    expect(boardRequests[0].data.variables?.input?.storeId).toBeUndefined();
    respondBoard(boardRequests[0], ["Retried"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Retried"]));
    expect(games.data.error).toBe("");
    expect(games.storeState).toBe("ready");
    games.onUnload();
  });

  it("loads once with the resolved store and latest filters after a pending first lookup", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    games.pickPlayer({ currentTarget: { dataset: { key: "3" } } });
    games.inputSearch({ detail: { value: "a" } });
    games.search();
    games.pickPlayer({ currentTarget: { dataset: { key: "4" } } });
    games.inputSearch({ detail: { value: "b" } });
    games.search();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(0);
    respondStoreList(storeRequests[0], ["store-a", "store-b"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1), {
      timeout: 1500,
    });
    expect(boardRequests[0].data.variables?.input).toMatchObject({
      storeId: "store-a",
      searchWords: "b",
      numOfPlayers: 4,
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[0], ["Latest"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Latest"]));
    await new Promise((resolve) => setTimeout(resolve, 420));
    expect(boardRequests).toHaveLength(1);
    expect(games.storeState).toBe("ready");
    games.onUnload();
  });

  it("discards a pending global library response after a later store refresh returns stores", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const initial = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(boardRequests[0], ["Global-first"]);
    await initial;
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Global-first"]));
    expect(games.storeState).toBe("ready");

    void games.search();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input?.storeId).toBeUndefined();
    const refresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], ["store-a"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      storeId: "store-a",
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[1], ["stale-global"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(games.data.games).toEqual([]);
    respondBoard(boardRequests[2], ["Store-live"]);
    await refresh;
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Store-live"]));
    games.onUnload();
  });

  it("discards a pending store inventory response after a refresh returns an empty store list", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const initial = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], ["store-a"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `Store-${index}`),
    );
    await initial;
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.storeState).toBe("ready");

    void games.search();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input?.storeId).toBe("store-a");
    const refresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input?.storeId).toBeUndefined();
    expect(games.data.games).toEqual([]);
    respondBoard(boardRequests[1], ["stale-store"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(games.data.games).toEqual([]);
    respondBoard(boardRequests[2], ["Global-live"]);
    await refresh;
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Global-live"]));
    games.onUnload();
  });

  it("keeps a user-picked store when an earlier store list refresh returns late", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const initial = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], ["store-a", "store-b"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(boardRequests[0], ["A-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["A-only"]));
    await initial;
    expect(games.data.storeChips).toHaveLength(2);

    const refresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    expect(games.data.storeId).toBe("store-b");
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input?.storeId).toBe("store-b");
    respondStoreList(storeRequests[1], ["store-a"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(games.data.storeId).toBe("store-b");
    expect(games.data.storeChips).toHaveLength(2);
    respondBoard(boardRequests[1], ["B-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-only"]));
    expect(games.data.error).toBe("");
    await refresh;
    games.onUnload();
  });

  it("does not write store list success after unload", async () => {
    saveToken("token-A");
    const storeRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      storeRequests.push(options),
    );
    const games = await loadGamesPage();
    games.onLoad({});
    const before = JSON.stringify(games.data);
    const pending = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    games.onUnload();
    respondStoreList(storeRequests[0], ["store-a"]);
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.stringify(games.data)).toBe(before);
  });

  it("does not write store list failure after unload", async () => {
    saveToken("token-A");
    const storeRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      storeRequests.push(options),
    );
    const games = await loadGamesPage();
    games.onLoad({});
    const before = JSON.stringify(games.data);
    const pending = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    games.onUnload();
    storeRequests[0].success({
      statusCode: 500,
      data: { message: "门店列表失败" },
    });
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.stringify(games.data)).toBe(before);
  });

  it("blocks load more during search debounce and starts the new search at offset zero", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.data.hasMore).toBe(true);
    games.inputSearch({ detail: { value: "新词" } });
    expect(games.data.hasMore).toBe(false);
    void games.more();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(1);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2), {
      timeout: 1500,
    });
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      searchWords: "新词",
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[1], ["新词结果"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["新词结果"]));
    games.onUnload();
  });

  it("discards in-flight load more after the search text changes", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    void games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input?.pagination?.offset).toBe(20);
    games.inputSearch({ detail: { value: "新词" } });
    expect(games.data.hasMore).toBe(false);
    respondBoard(boardRequests[1], ["旧分页"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardNames(games)).toHaveLength(20);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3), {
      timeout: 1500,
    });
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      storeId: "store-a",
      searchWords: "新词",
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[2], ["新词结果"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["新词结果"]));
    games.onUnload();
  });

  it("uses the blended search and store conditions once after a debounce", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(boardRequests[0], ["A-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["A-only"]));
    games.inputSearch({ detail: { value: "新词" } });
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-b",
      searchWords: "新词",
      numOfPlayers: undefined,
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[1], ["B-新词"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["B-新词"]));
    await new Promise((resolve) => setTimeout(resolve, 420));
    expect(boardRequests).toHaveLength(2);
    games.onUnload();
  });

  it("uses the blended search and player conditions once after a debounce", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(boardRequests[0], ["A-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["A-only"]));
    games.inputSearch({ detail: { value: "新词" } });
    games.pickPlayer({ currentTarget: { dataset: { key: "4" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      searchWords: "新词",
      numOfPlayers: 4,
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[1], ["A-新词-4"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["A-新词-4"]));
    await new Promise((resolve) => setTimeout(resolve, 420));
    expect(boardRequests).toHaveLength(2);
    games.onUnload();
  });

  it("accepts only the final result after successive search changes", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(boardRequests[0], ["A-only"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["A-only"]));
    games.inputSearch({ detail: { value: "a" } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2), {
      timeout: 1500,
    });
    games.inputSearch({ detail: { value: "ab" } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3), {
      timeout: 1500,
    });
    games.inputSearch({ detail: { value: "abc" } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(4), {
      timeout: 1500,
    });
    expect(
      boardRequests
        .slice(1, 4)
        .map((request) => request.data.variables?.input?.searchWords),
    ).toEqual(["a", "ab", "abc"]);
    expect(
      boardRequests
        .slice(1, 4)
        .map((request) => request.data.variables?.input?.pagination?.offset),
    ).toEqual([0, 0, 0]);
    respondBoard(boardRequests[1], ["旧-a"]);
    respondBoard(boardRequests[2], ["旧-ab"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardNames(games)).toEqual([]);
    respondBoard(boardRequests[3], ["最终-abc"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["最终-abc"]));
    games.onUnload();
  });

  it("starts pagination from zero after clearing a search", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    games.inputSearch({ detail: { value: "词" } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2), {
      timeout: 1500,
    });
    respondBoard(
      boardRequests[1],
      Array.from({ length: 20 }, (_, index) => `词-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    games.clearSearch();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      storeId: "store-a",
      pagination: { offset: 0, limit: 20 },
    });
    expect(boardRequests[2].data.variables?.input?.searchWords).toBeUndefined();
    respondBoard(boardRequests[2], ["清空后"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["清空后"]));
    games.onUnload();
  });

  it("still appends same-condition pages normally", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.data.hasMore).toBe(true);
    expect(games.data.busy).toBe(false);
    void games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      pagination: { offset: 20, limit: 20 },
    });
    respondBoard(boardRequests[1], ["A-20", "A-21"]);
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(22));
    expect(boardNames(games).slice(-2)).toEqual(["A-20", "A-21"]);
    expect(games.data.hasMore).toBe(false);
    games.onUnload();
  });

  it("does not write UI for in-flight pagination after unload", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    void games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    const before = JSON.stringify(games.data);
    games.onUnload();
    respondBoard(boardRequests[1], ["A-extra"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.stringify(games.data)).toBe(before);
    void games.more();
    expect(boardRequests).toHaveLength(2);
  });

  it("clears the old inventory when a debounced search is refreshed by onShow and the new query fails", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.data.hasMore).toBe(true);
    games.inputSearch({ detail: { value: "z" } });
    expect(games.data.hasMore).toBe(false);
    games.onShow();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      searchWords: "z",
      pagination: { offset: 0, limit: 20 },
    });
    expect(games.data.games).toEqual([]);
    expect(games.data.hasMore).toBe(false);
    boardRequests[1].success({
      statusCode: 500,
      data: { message: "新搜索失败" },
    });
    await vi.waitFor(() => expect(games.data.error).toContain("新搜索失败"));
    expect(games.data.games).toEqual([]);
    expect(games.data.hasMore).toBe(false);
    expect(games.data.busy).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(boardRequests).toHaveLength(2);
    games.onUnload();
  });

  it("reloads a pending debounced search on pull-down refresh with offset zero", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    games.inputSearch({ detail: { value: "z" } });
    games.onPullDownRefresh();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      searchWords: "z",
      pagination: { offset: 0, limit: 20 },
    });
    expect(games.data.games).toEqual([]);
    respondBoard(boardRequests[1], ["Z-result"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["Z-result"]));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(boardRequests).toHaveLength(2);
    games.onUnload();
  });

  it("accepts another search input during a store-refresh query for an earlier keyword", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    games.inputSearch({ detail: { value: "z" } });
    games.onShow();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(games.data.games).toEqual([]);
    games.inputSearch({ detail: { value: "zz" } });
    expect(games.data.hasMore).toBe(false);
    respondBoard(boardRequests[1], ["旧-z"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardNames(games)).toEqual([]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3), {
      timeout: 1500,
    });
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      storeId: "store-a",
      searchWords: "zz",
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[2], ["新-zz"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["新-zz"]));
    games.onUnload();
  });

  it("blocks direct load(true) for an in-flight whitespace-only search change", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    games.inputSearch({ detail: { value: "   " } });
    expect(games.data.hasMore).toBe(false);
    await games.load(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(1);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2), {
      timeout: 1500,
    });
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      pagination: { offset: 0, limit: 20 },
    });
    expect(boardRequests[1].data.variables?.input?.searchWords).toBeUndefined();
    respondBoard(boardRequests[1], ["空格刷新"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["空格刷新"]));
    games.onUnload();
  });

  it("blocks direct load(true) when the search text quickly returns to the old keyword", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    games.inputSearch({ detail: { value: "z" } });
    games.inputSearch({ detail: { value: "" } });
    expect(games.data.hasMore).toBe(false);
    await games.load(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(1);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2), {
      timeout: 1500,
    });
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      pagination: { offset: 0, limit: 20 },
    });
    expect(boardRequests[1].data.variables?.input?.searchWords).toBeUndefined();
    respondBoard(boardRequests[1], ["重新搜索"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["重新搜索"]));
    games.onUnload();
  });

  it("clears a list owned by another player condition during a same-store refresh", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    games.setData({ player: "4" });
    games.onShow();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      numOfPlayers: 4,
      pagination: { offset: 0, limit: 20 },
    });
    expect(games.data.games).toEqual([]);
    expect(games.data.hasMore).toBe(false);
    games.onUnload();
  });

  it("reuses an identical first-page board request across rapid onShow refreshes", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    games.onShow();
    games.onShow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(1);
    respondBoard(boardRequests[0], ["only-once"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["only-once"]));
    expect(games.data.busy).toBe(false);
    games.onUnload();
  });

  it("reuses the in-flight first-page board request on pull-down refresh", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    games.onPullDownRefresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(1);
    respondBoard(boardRequests[0], ["pulled"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["pulled"]));
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("allows a fresh same-condition request after the shared first-page request fails", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    games.onShow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(1);
    boardRequests[0].success({
      statusCode: 500,
      data: { message: "首次库存失败" },
    });
    await vi.waitFor(() => expect(games.data.error).toContain("首次库存失败"));
    expect(games.data.busy).toBe(false);
    games.onShow();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    respondBoard(boardRequests[1], ["retry-ok"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["retry-ok"]));
    expect(games.data.error).toBe("");
    games.onUnload();
  });

  it("starts fresh requests for changed search, store and player conditions during a first-page wait", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    games.inputSearch({ detail: { value: "z" } });
    void games.search();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      searchWords: "z",
      pagination: { offset: 0, limit: 20 },
    });
    games.pickStore({ currentTarget: { dataset: { id: "store-b" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      storeId: "store-b",
      searchWords: "z",
      pagination: { offset: 0, limit: 20 },
    });
    games.pickPlayer({ currentTarget: { dataset: { key: "4" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(4));
    expect(boardRequests[3].data.variables?.input).toMatchObject({
      storeId: "store-b",
      searchWords: "z",
      numOfPlayers: 4,
      pagination: { offset: 0, limit: 20 },
    });
    games.onUnload();
  });

  it("starts a first-page refresh instead of reusing an in-flight load-more request", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    void games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input?.pagination?.offset).toBe(20);
    games.onShow();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      storeId: "store-a",
      pagination: { offset: 0, limit: 20 },
    });
    respondBoard(boardRequests[1], ["old-append"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardNames(games)).toHaveLength(20);
    respondBoard(boardRequests[2], ["refresh-0"]);
    await vi.waitFor(() => expect(boardNames(games)).toEqual(["refresh-0"]));
    games.onUnload();
  });

  it("keeps global pagination usable when a same-condition refresh fails", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const initial = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `Global-${index}`),
    );
    await initial;
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.data.hasMore).toBe(true);

    const refresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(games.data.games).toHaveLength(20);
    boardRequests[1].success({
      statusCode: 500,
      data: { message: "全量刷新失败" },
    });
    await vi.waitFor(() => expect(games.data.error).toContain("全量刷新失败"));
    await refresh;
    expect(games.data.games).toHaveLength(20);
    expect(games.data.hasMore).toBe(true);
    expect(games.data.busy).toBe(false);

    void games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      pagination: { offset: 20, limit: 20 },
    });
    expect(boardRequests[2].data.variables?.input?.storeId).toBeUndefined();
    expect(boardRequests[2].data.variables?.input?.searchWords).toBeUndefined();
    respondBoard(boardRequests[2], ["Global-20"]);
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(21));
    expect(games.data.hasMore).toBe(false);
    games.onUnload();
  });

  it("keeps store pagination usable when a same-condition refresh fails", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const initial = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], ["store-a"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `Store-${index}`),
    );
    await initial;
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.data.hasMore).toBe(true);

    const refresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], ["store-a"]);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(games.data.games).toHaveLength(20);
    boardRequests[1].success({
      statusCode: 500,
      data: { message: "门店库存刷新失败" },
    });
    await vi.waitFor(() =>
      expect(games.data.error).toContain("门店库存刷新失败"),
    );
    await refresh;
    expect(games.data.games).toHaveLength(20);
    expect(games.data.hasMore).toBe(true);
    expect(games.data.busy).toBe(false);

    void games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    expect(boardRequests[2].data.variables?.input).toMatchObject({
      storeId: "store-a",
      pagination: { offset: 20, limit: 20 },
    });
    respondBoard(boardRequests[2], ["Store-20"]);
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(21));
    expect(games.data.hasMore).toBe(false);
    games.onUnload();
  });

  it("does not keep the old inventory when a player-filter refresh fails", async () => {
    const { games, boardRequests } = await startGamesWithHeldLoads();
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `A-${index}`),
    );
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    games.pickPlayer({ currentTarget: { dataset: { key: "4" } } });
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    expect(boardRequests[1].data.variables?.input).toMatchObject({
      storeId: "store-a",
      numOfPlayers: 4,
      pagination: { offset: 0, limit: 20 },
    });
    expect(games.data.games).toEqual([]);
    boardRequests[1].success({
      statusCode: 500,
      data: { message: "人数筛选失败" },
    });
    await vi.waitFor(() => expect(games.data.error).toContain("人数筛选失败"));
    expect(games.data.games).toEqual([]);
    expect(games.data.hasMore).toBe(false);
    expect(games.data.busy).toBe(false);
    void games.more();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(boardRequests).toHaveLength(2);
    games.onUnload();
  });

  it("restores pagination after a failed global refresh is followed by a successful reload", async () => {
    saveToken("token-A");
    const { games, storeRequests, boardRequests } =
      await loadGamesWithHeldStoreAndBoardRequests();
    games.onLoad({});
    const initial = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    respondStoreList(storeRequests[0], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(1));
    respondBoard(
      boardRequests[0],
      Array.from({ length: 20 }, (_, index) => `Global-${index}`),
    );
    await initial;
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));

    const failedRefresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));
    respondStoreList(storeRequests[1], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(2));
    boardRequests[1].success({
      statusCode: 500,
      data: { message: "全量刷新失败" },
    });
    await vi.waitFor(() => expect(games.data.error).toContain("全量刷新失败"));
    await failedRefresh;
    expect(games.data.games).toHaveLength(20);

    const successfulRefresh = games.ensureStores();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(3));
    respondStoreList(storeRequests[2], []);
    await vi.waitFor(() => expect(boardRequests).toHaveLength(3));
    respondBoard(
      boardRequests[2],
      Array.from({ length: 20 }, (_, index) => `Fresh-${index}`),
    );
    await successfulRefresh;
    await vi.waitFor(() => expect(boardNames(games)[0]).toBe("Fresh-0"));
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(20));
    expect(games.data.error).toBe("");
    expect(games.data.hasMore).toBe(true);

    void games.more();
    await vi.waitFor(() => expect(boardRequests).toHaveLength(4));
    expect(boardRequests[3].data.variables?.input).toMatchObject({
      pagination: { offset: 20, limit: 20 },
    });
    expect(boardRequests[3].data.variables?.input?.storeId).toBeUndefined();
    respondBoard(boardRequests[3], ["Fresh-20"]);
    await vi.waitFor(() => expect(boardNames(games)).toHaveLength(21));
    expect(games.data.hasMore).toBe(false);
    games.onUnload();
  });

  it("carries the selected store into a game detail page", async () => {
    saveToken("token-A");
    respondGamesRequests();
    const games = await loadGamesPage();
    games.onLoad({});
    games.onShow();
    await vi.waitFor(() => expect(games.data.storeChips).toHaveLength(2));
    await vi.waitFor(() => expect(games.data.games).toHaveLength(1));

    games.pickStore({
      currentTarget: { dataset: { id: "store-b" } },
    });
    await vi.waitFor(() => expect(games.data.storeId).toBe("store-b"));
    await vi.waitFor(() => expect(games.data.games).toHaveLength(1));
    games.open({
      currentTarget: {
        dataset: { id: "game-store-b", name: "卡坦岛乙", cover: "" },
      },
    });

    const navigation = wx.navigateTo.mock.calls.at(-1)?.[0] as { url: string };
    const params = new URL(navigation.url, "https://example.test").searchParams;
    expect(params.get("id")).toBe("game-store-b");
    expect(params.get("storeId")).toBe("store-b");
    games.onUnload();
  });
});
