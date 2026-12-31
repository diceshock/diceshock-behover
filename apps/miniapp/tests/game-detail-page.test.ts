import { beforeEach, expect, it, vi } from "vitest";
import {
  BoardGameDocument,
  StoresDocument,
} from "../src/graphql/__generated__/operations";
import { saveToken } from "../src/services/client";

type RequestOptions = {
  data: { query?: string; variables?: Record<string, unknown> };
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
let template: Record<string, unknown> | undefined;

type GamePage = {
  data: Record<string, unknown> & {
    name: string;
    storeId: string;
    storeName: string;
    storeNote: string;
    storeBlocked: boolean;
  };
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  start: () => void;
  setData: (patch: Record<string, unknown>) => void;
};

const stores = [
  { id: "s1", name: "独立门店", inventoryMode: "managed" },
  { id: "s2", name: "共享门店", inventoryMode: "shared" },
];

function gameResponse(stocks: unknown[]) {
  return {
    id: "g1",
    schName: "卡坦岛",
    engName: "Catan",
    playerNum: "[2,3,4]",
    bestPlayerNum: "[3]",
    coverUrl: null,
    gstoneRating: 8.2,
    stock: null,
    category: "[]",
    mode: null,
    content: null,
    stocks,
  };
}

function respondWith(game: unknown) {
  wx.request.mockImplementation((options: RequestOptions) => {
    const query = options.data.query ?? "";
    if (query === StoresDocument.toString()) {
      options.success({
        statusCode: 200,
        data: { data: { trpgStores: stores } },
      });
      return;
    }
    if (query === BoardGameDocument.toString()) {
      options.success({
        statusCode: 200,
        data: { data: { ownedBoardGame: game } },
      });
      return;
    }
    throw new Error("unexpected request");
  });
}

async function loadGamePage() {
  if (!template) {
    await import("../src/pages/game/index");
    const call = [...Page.mock.calls].reverse().find((entry) => {
      const options = entry[0] as
        | { data?: Record<string, unknown> }
        | undefined;
      return (
        options?.data &&
        "difficultyText" in options.data &&
        "storeBlocked" in options.data
      );
    });
    if (!call) throw new Error("game detail template missing");
    template = call[0] as Record<string, unknown>;
  }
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
  return page as unknown as GamePage;
}

function navigateStoreId(): string | null {
  const call = wx.navigateTo.mock.calls.at(-1)?.[0] as { url: string };
  return new URL(call.url, "https://example.test").searchParams.get("storeId");
}

beforeEach(() => {
  vi.clearAllMocks();
  storage.clear();
  wx.getStorageSync.mockImplementation((key: string) => storage.get(key) ?? "");
  wx.setStorageSync.mockImplementation((key: string, value: string) =>
    storage.set(key, value),
  );
  wx.removeStorageSync.mockImplementation((key: string) => storage.delete(key));
  wx.navigateTo.mockImplementation(() => {});
  wx.navigateBack.mockImplementation(() => {});
  saveToken("token-A");
});

it("keeps the selected shared store without inventing a stock quantity", async () => {
  respondWith(
    gameResponse([
      {
        storeId: "s1",
        storeName: "独立门店",
        quantity: 2,
        status: "available",
      },
    ]),
  );
  const page = await loadGamePage();
  page.onLoad({ id: "g1", storeId: "s2" });
  page.onShow();
  await vi.waitFor(() => expect(page.data.name).toBe("卡坦岛"));

  expect(page.data.storeName).toBe("共享门店");
  expect(page.data.storeNote).toContain("未登记具体库存数量");
  expect(page.data.storeBlocked).toBe(false);
  page.start();
  expect(navigateStoreId()).toBe("s2");
});

it("shows registered stock for a shared store without blocking the selected store", async () => {
  respondWith(
    gameResponse([
      {
        storeId: "s2",
        storeName: "共享门店",
        quantity: 2,
        status: "available",
      },
    ]),
  );
  const page = await loadGamePage();
  page.onLoad({ id: "g1", storeId: "s2" });
  page.onShow();
  await vi.waitFor(() => expect(page.data.name).toBe("卡坦岛"));

  expect(page.data.storeName).toBe("共享门店");
  expect(page.data.storeNote).toBe("共享桌游库，已登记 2 套");
  expect(page.data.storeBlocked).toBe(false);
  page.start();
  expect(navigateStoreId()).toBe("s2");
});

it("keeps the selected shared store even when no stock records exist", async () => {
  respondWith({ ...gameResponse([]), id: "g2" });
  const page = await loadGamePage();
  page.onLoad({ id: "g2", storeId: "s2" });
  page.onShow();
  await vi.waitFor(() => expect(page.data.name).toBe("卡坦岛"));

  expect(page.data.storeName).toBe("共享门店");
  expect(page.data.storeBlocked).toBe(false);
  page.start();
  const call = wx.navigateTo.mock.calls.at(-1)?.[0] as { url: string };
  const params = new URL(call.url, "https://example.test").searchParams;
  expect(params.get("storeId")).toBe("s2");
  expect(params.get("boardGameId")).toBe("g2");
});

it("does not preselect another store for a direct link without a source store", async () => {
  respondWith(
    gameResponse([
      {
        storeId: "s1",
        storeName: "独立门店",
        quantity: 2,
        status: "available",
      },
    ]),
  );
  const page = await loadGamePage();
  page.onLoad({ id: "g1" });
  page.onShow();
  await vi.waitFor(() => expect(page.data.name).toBe("卡坦岛"));

  expect(page.data.storeId).toBe("");
  page.start();
  expect(navigateStoreId()).toBe("");
});

it("blocks the managed store when this game has no recorded stock", async () => {
  respondWith(gameResponse([]));
  const page = await loadGamePage();
  page.onLoad({ id: "g1", storeId: "s1" });
  page.onShow();
  await vi.waitFor(() => expect(page.data.name).toBe("卡坦岛"));

  expect(page.data.storeBlocked).toBe(true);
  expect(page.data.storeNote).toContain("无法在该店发起约局");
  page.start();
  expect(wx.navigateTo).not.toHaveBeenCalled();
});

it("passes an invalidated store to the edit page for explicit re-confirmation", async () => {
  respondWith(gameResponse([]));
  const page = await loadGamePage();
  page.onLoad({ id: "g1", storeId: "gone" });
  page.onShow();
  await vi.waitFor(() => expect(page.data.name).toBe("卡坦岛"));

  expect(page.data.storeBlocked).toBe(false);
  expect(page.data.storeNote).toContain("已失效");
  page.start();
  expect(navigateStoreId()).toBe("gone");
});
