import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActiveDocument,
  CreateActiveDocument,
  StoresDocument,
  UpdateActiveDocument,
} from "../src/graphql/__generated__/operations";
import { expireSession, saveToken } from "../src/services/client";

type RequestOptions = {
  url: string;
  header?: Record<string, string>;
  data: { query?: string };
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
let requests: RequestOptions[] = [];
let optionsTemplate: Record<string, unknown> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  storage.clear();
  requests = [];
  wx.getStorageSync.mockImplementation((key: string) => storage.get(key) ?? "");
  wx.setStorageSync.mockImplementation((key: string, value: string) =>
    storage.set(key, value),
  );
  wx.removeStorageSync.mockImplementation((key: string) => storage.delete(key));
  wx.request.mockImplementation((options: RequestOptions) => {
    requests.push(options);
    respond(options, "active");
  });
  wx.navigateTo.mockImplementation(() => {});
  wx.navigateBack.mockImplementation(() => {});
  wx.redirectTo.mockImplementation(() => {});
});

const storesResponse = {
  data: {
    trpgStores: [
      { id: "store-a", name: "验收门店甲" },
      { id: "store-b", name: "验收门店乙" },
    ],
  },
};
const activeResponse = {
  data: {
    active: {
      id: "active-a",
      kind: "board",
      title: "A 的旧约局",
      content: "旧说明",
      boardGame: null,
      date: "2026-12-24",
      time: "19:00",
      maxPlayers: 6,
      storeId: "store-a",
      format: null,
    },
  },
};

function respond(options: RequestOptions, mode: "active" | "empty" = "active") {
  const query = options.data.query ?? "";
  if (query === StoresDocument.toString()) {
    options.success({ statusCode: 200, data: storesResponse });
    return;
  }
  if (query === ActiveDocument.toString()) {
    options.success({ statusCode: 200, data: activeResponse });
    return;
  }
  if (query === UpdateActiveDocument.toString()) {
    options.success({
      statusCode: 200,
      data: { data: { updateActive: activeResponse.data.active } },
    });
    return;
  }
  if (query === CreateActiveDocument.toString()) {
    options.success({
      statusCode: 200,
      data: {
        data: {
          createActive: { id: mode === "empty" ? "new-b" : "new-active" },
        },
      },
    });
    return;
  }
  throw new Error("unexpected request");
}

type ActiveEditPage = {
  data: Record<string, unknown> & {
    editingId: string;
    kind: string;
    title: string;
    content: string;
    boardGameId: string;
    boardGameName: string;
    boardGameCover: string;
    stores: { id: string; name: string }[];
    storeIndex: number;
    date: string;
    time: string;
    maxPlayers: string;
    formatIndex: number;
    storeIdParam: string;
    error: string;
    busy: boolean;
  };
  disposed: boolean;
  detailLoaded: boolean;
  storesLoaded: boolean;
  draftOwner: string;
  draftEpoch: number;
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  onUnload: () => void;
  submit: () => void;
  field: (e: {
    detail: { value: string };
    currentTarget: { dataset: { key: string } };
  }) => void;
  pickKind: (e: { currentTarget: { dataset: { kind: string } } }) => void;
};

async function loadPage() {
  if (!optionsTemplate) {
    await import("../src/pages/active-edit/index");
    optionsTemplate = Page.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  }
  const options = optionsTemplate as Record<string, unknown> & {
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
  return page as unknown as ActiveEditPage;
}

function hasMutation(query: string) {
  return requests.some((request) => request.data.query === query);
}

function editField(page: ActiveEditPage, key: string, value: string) {
  page.field({ currentTarget: { dataset: { key } }, detail: { value } });
}

describe("active edit draft isolation", () => {
  it("keeps the same user's draft across picker return and ordinary onShow", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "周五桌游局");
    editField(page, "content", "新手友好");
    editField(page, "maxPlayers", "6");

    storage.set(
      "pending-board-game",
      JSON.stringify({ id: "game-1", name: "阿瓦隆", coverUrl: "" }),
    );
    page.onShow();
    await vi.waitFor(() => expect(page.data.boardGameName).toBe("阿瓦隆"));
    expect(page.data.title).toBe("周五桌游局");
    expect(page.data.content).toBe("新手友好");
    expect(page.data.maxPlayers).toBe("6");

    page.onShow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(page.data.title).toBe("周五桌游局");
    expect(page.data.boardGameName).toBe("阿瓦隆");
    expect(wx.navigateTo).not.toHaveBeenCalled();
    page.onUnload();
  });

  it("clears an edit draft on expiry and cannot update the old active after B logs in", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    editField(page, "title", "A 修改后的标题");
    editField(page, "content", "A 的草稿内容");
    editField(page, "maxPlayers", "8");

    expireSession();
    expect(page.data.editingId).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.content).toBe("");
    expect(page.data.maxPlayers).toBe("4");
    expect(page.data.error).toContain("登录已过期");
    expect(page.detailLoaded).toBe(false);
    expect(page.storesLoaded).toBe(false);

    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.editingId).toBe("");
    expect(page.data.title).toBe("");
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(false);

    editField(page, "title", "B 的新约局");
    editField(page, "content", "B 自行填写");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    const create = requests.find(
      (request) => request.data.query === CreateActiveDocument.toString(),
    );
    expect(create).toBeDefined();
    expect(create?.header?.Authorization).toBe("Bearer token-B");
    expect(JSON.stringify(create?.data)).toContain("B 的新约局");
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(false);
    page.onUnload();
  });

  it("does not let a stale edit-detail response refill data after expiry", async () => {
    saveToken("token-A");
    let pendingActive: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        pendingActive = options;
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(pendingActive).toBeDefined());
    editField(page, "title", "A 未提交的草稿");
    expireSession();
    pendingActive?.success({ statusCode: 200, data: activeResponse });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.editingId).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.content).toBe("");
    expect(page.detailLoaded).toBe(false);
    page.onUnload();
  });

  it("does not let a stale store-list response refill stores after expiry", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 草稿");

    let pendingStores: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        pendingStores = options;
        return;
      }
      respond(options);
    });
    page.onShow();
    await vi.waitFor(() => expect(pendingStores).toBeDefined());
    expireSession();
    pendingStores?.success({ statusCode: 200, data: storesResponse });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.stores).toEqual([{ id: "", name: "不指定门店" }]);
    expect(page.data.title).toBe("");
    page.onUnload();
  });

  it("refuses to submit an A draft with B's token if no expiry event fired", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 的草稿");
    editField(page, "content", "A 的说明");

    saveToken("token-B");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(false);
    expect(page.data.title).toBe("");
    expect(page.data.content).toBe("");
    expect(page.data.error).not.toBe("");
    page.onUnload();
  });

  it("redirects to login only once when an unauthenticated user cancels it", async () => {
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    expect(wx.navigateTo).toHaveBeenCalledTimes(1);
    expect(wx.navigateTo.mock.calls[0]?.[0]).toMatchObject({
      url: "/pages/login/index",
    });
    page.onShow();
    page.onShow();
    expect(wx.navigateTo).toHaveBeenCalledTimes(1);

    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(wx.navigateTo).toHaveBeenCalledTimes(1);
    editField(page, "title", "B 登录后的约局");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(hasMutation(CreateActiveDocument.toString())).toBe(true);
    page.onUnload();
  });

  it("keeps normal same-user editing and submits an update", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    editField(page, "title", "A 修改后的标题");
    page.onShow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(page.data.title).toBe("A 修改后的标题");
    expect(page.data.editingId).toBe("active-a");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    const update = requests.find(
      (request) => request.data.query === UpdateActiveDocument.toString(),
    );
    expect(update).toBeDefined();
    expect(JSON.stringify(update?.data)).toContain("A 修改后的标题");
    expect(update?.header?.Authorization).toBe("Bearer token-A");
    page.onUnload();
  });
});
