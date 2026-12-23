import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BoardGamesDocument,
  StoresDocument,
} from "../src/graphql/__generated__/operations";
import { expireSession, saveToken } from "../src/services/client";

type RequestOptions = {
  data: {
    query?: string;
    variables?: { input?: { storeId?: string } };
  };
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
  };
  pickSource: string;
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  onUnload: () => void;
  ensureStores: () => Promise<void>;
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
});
