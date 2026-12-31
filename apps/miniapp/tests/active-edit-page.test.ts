import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActiveDocument,
  CreateActiveDocument,
  StoresDocument,
  UpdateActiveDocument,
} from "../src/graphql/__generated__/operations";
import {
  clearToken,
  expireSession,
  saveToken,
  token,
} from "../src/services/client";

type RequestOptions = {
  url: string;
  header?: Record<string, string>;
  data: { query?: string; variables?: Record<string, unknown> };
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

function storeListResponse(ids: string[]) {
  return {
    data: {
      trpgStores: ids.map((id) => ({ id, name: `验收门店 ${id}` })),
    },
  };
}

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

function activeDataWith(title: string, extra: Record<string, unknown> = {}) {
  return {
    data: {
      active: { ...activeResponse.data.active, title, ...extra },
    },
  };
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
    storeLoadFailed: boolean;
    storePreselectMissing: boolean;
    storeChoiceMissing: boolean;
    error: string;
    busy: boolean;
    draftEditable: boolean;
    detailLoading: boolean;
    detailReady: boolean;
    detailFailed: boolean;
    detailError: string;
    loginRequired: boolean;
    loginOpening: boolean;
    sessionUnavailable: boolean;
    createCompleted: boolean;
    navigationFailed: boolean;
  };
  disposed: boolean;
  detailLoaded: boolean;
  storesLoaded: boolean;
  draftOwner: string;
  draftEpoch: number;
  createdActiveId: string;
  createdSessionToken: string;
  createdSessionVersion: number;
  navigationDeferred: boolean;
  navigationPending: boolean;
  mutationPending: boolean;
  createUncertain: boolean;
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  onUnload: () => void;
  submit: () => void;
  chooseGame: () => void;
  chooseNoStore: () => void;
  retryDetail: () => void;
  relogin: () => void;
  retrySession: () => Promise<void> | undefined;
  retryNavigation: () => void;
  setData: (patch: Record<string, unknown>) => void;
  pick: (e: {
    detail: { value: string | number };
    currentTarget: { dataset: { key: string } };
  }) => void;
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

function mutationInput(query: string) {
  const request = requests.find((item) => item.data.query === query);
  const variables = request?.data.variables as
    | { input?: Record<string, unknown> }
    | undefined;
  return variables?.input;
}

function holdStoresAndActive() {
  const stores: RequestOptions[] = [];
  const active: RequestOptions[] = [];
  wx.request.mockImplementation((options: RequestOptions) => {
    requests.push(options);
    if (options.data.query === StoresDocument.toString()) {
      stores.push(options);
      return;
    }
    if (options.data.query === ActiveDocument.toString()) {
      active.push(options);
      return;
    }
    respond(options);
  });
  return { stores, active };
}

function holdMutations() {
  const creates: RequestOptions[] = [];
  const updates: RequestOptions[] = [];
  wx.request.mockImplementation((options: RequestOptions) => {
    requests.push(options);
    if (options.data.query === CreateActiveDocument.toString()) {
      creates.push(options);
      return;
    }
    if (options.data.query === UpdateActiveDocument.toString()) {
      updates.push(options);
      return;
    }
    respond(options);
  });
  return { creates, updates };
}

function editField(page: ActiveEditPage, key: string, value: string) {
  page.field({ currentTarget: { dataset: { key } }, detail: { value } });
}

function failSessionRead() {
  const original = wx.getStorageSync.getMockImplementation() as
    | ((key: string) => string)
    | undefined;
  wx.getStorageSync.mockImplementation((key: string) => {
    if (key === "diceshock-miniapp-session")
      throw new Error("session read failed");
    return original ? original(key) : "";
  });
}

function restoreStorageRead() {
  wx.getStorageSync.mockImplementation((key: string) => storage.get(key) ?? "");
}

function setSessionReadPlan(plan: ("ok" | "fail")[]) {
  const original = wx.getStorageSync.getMockImplementation() as
    | ((key: string) => string)
    | undefined;
  let index = 0;
  wx.getStorageSync.mockImplementation((key: string) => {
    if (key === "diceshock-miniapp-session") {
      const step = plan[index] ?? "ok";
      index += 1;
      if (step === "fail") throw new Error("transient session read failure");
    }
    return original ? original(key) : "";
  });
}

function failSessionReadAfter(successes: number) {
  const original = wx.getStorageSync.getMockImplementation() as
    | ((key: string) => string)
    | undefined;
  let seen = 0;
  let failed = false;
  wx.getStorageSync.mockImplementation((key: string) => {
    if (key === "diceshock-miniapp-session") {
      seen += 1;
      if (!failed && seen > successes) {
        failed = true;
        throw new Error("transient session read failure");
      }
    }
    return original ? original(key) : "";
  });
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

    page.chooseGame();
    const navigation = wx.navigateTo.mock.calls.at(-1)?.[0] as {
      url: string;
    };
    const source =
      new URL(navigation.url, "https://example.test").searchParams.get(
        "pickSource",
      ) ?? "";
    expect(source).not.toBe("");
    await import("../src/pages/games/index");
    const gamesOptions = Page.mock.calls.at(-1)?.[0] as Record<
      string,
      unknown
    > & {
      data: Record<string, unknown>;
    };
    const gamesData = structuredClone(gamesOptions.data);
    const games = {
      ...gamesOptions,
      data: gamesData,
      disposed: false,
      setData(patch: Record<string, unknown>) {
        Object.assign(gamesData, patch);
      },
    } as unknown as Record<string, unknown> & {
      data: { error: string };
      onLoad: (options: Record<string, string | undefined>) => void;
      open: (e: {
        currentTarget: {
          dataset: { id: string; name: string; cover: string };
        };
      }) => void;
    };
    for (const [key, value] of Object.entries(gamesOptions)) {
      if (typeof value === "function") games[key] = value.bind(games);
    }
    games.onLoad({ pick: "1", storeId: "store-a", pickSource: source });
    games.open({
      currentTarget: { dataset: { id: "game-1", name: "阿瓦隆", cover: "" } },
    });
    expect(storage.get("pending-board-game") ?? "").not.toContain("token-A");
    page.onShow();
    await vi.waitFor(() => expect(page.data.boardGameName).toBe("阿瓦隆"));
    expect(page.data.title).toBe("周五桌游局");
    expect(page.data.content).toBe("新手友好");
    expect(page.data.maxPlayers).toBe("6");

    const navigationsAfterPick = wx.navigateTo.mock.calls.length;
    page.onShow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(page.data.title).toBe("周五桌游局");
    expect(page.data.boardGameName).toBe("阿瓦隆");
    expect(wx.navigateTo).toHaveBeenCalledTimes(navigationsAfterPick);
    page.onUnload();
  });

  it("clears an edit draft on expiry and cannot update the old active after B logs in", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    expect(page.data.content).toBe("旧说明");
    expect(page.data.maxPlayers).toBe("6");
    expect(page.data.storeIndex).toBe(1);
    expect(page.data.date).toBe("2026-12-24");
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

  it("blocks input and submit while the edit detail is still loading", async () => {
    saveToken("token-A");
    const activeRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        activeRequests.push(options);
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(activeRequests).toHaveLength(1));
    expect(page.data.detailLoading).toBe(true);
    expect(page.data.detailReady).toBe(false);

    editField(page, "title", "加载期间提前输入");
    expect(page.data.title).toBe("");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(false);
    expect(page.data.error).not.toBe("");

    activeRequests[0].success({ statusCode: 200, data: activeResponse });
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    expect(page.data.detailLoading).toBe(false);
    expect(page.data.detailReady).toBe(true);
    expect(page.data.error).toBe("");
    editField(page, "title", "A 修改后的标题");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(true);
    page.onUnload();
  });

  it("blocks submit after detail failure and allows a successful retry", async () => {
    saveToken("token-A");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        options.success({
          statusCode: 500,
          data: { message: "详情加载失败" },
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.detailFailed).toBe(true));
    expect(page.data.error).toContain("详情加载失败");
    editField(page, "title", "失败后填写标题");
    expect(page.data.title).toBe("");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(false);
    expect(page.data.error).not.toBe("");

    const activeRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        activeRequests.push(options);
        return;
      }
      respond(options);
    });
    page.retryDetail();
    await vi.waitFor(() => expect(activeRequests).toHaveLength(1));
    activeRequests[0].success({ statusCode: 200, data: activeResponse });
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    expect(page.data.detailFailed).toBe(false);
    expect(page.data.detailReady).toBe(true);
    expect(page.data.error).toBe("");
    editField(page, "title", "A 重试后的标题");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    const update = requests.find(
      (request) => request.data.query === UpdateActiveDocument.toString(),
    );
    expect(JSON.stringify(update?.data)).toContain("A 重试后的标题");
    page.onUnload();
  });

  it("ignores an earlier edit-detail response when same-account onShow requests race", async () => {
    saveToken("token-A");
    const activeRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        activeRequests.push(options);
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(activeRequests).toHaveLength(1));
    page.onShow();
    await vi.waitFor(() => expect(activeRequests).toHaveLength(2));

    activeRequests[1].success({
      statusCode: 200,
      data: activeDataWith("第二次加载的标题"),
    });
    await vi.waitFor(() => expect(page.data.title).toBe("第二次加载的标题"));
    expect(page.data.detailReady).toBe(true);
    editField(page, "title", "用户刚修改的标题");

    activeRequests[0].success({
      statusCode: 200,
      data: activeDataWith("第一次迟到的标题"),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.title).toBe("用户刚修改的标题");
    expect(page.data.detailReady).toBe(true);
    page.onUnload();
  });

  it("ignores a stale store-list response when same-account onShow requests race", async () => {
    saveToken("token-A");
    const storeRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        storeRequests.push(options);
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));
    page.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(2));

    storeRequests[1].success({
      statusCode: 200,
      data: {
        data: { trpgStores: [{ id: "store-new", name: "最新门店" }] },
      },
    });
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(2));
    editField(page, "title", "稳定草稿");
    storeRequests[0].success({ statusCode: 200, data: storesResponse });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.stores).toEqual([
      { id: "", name: "不指定门店" },
      { id: "store-new", name: "最新门店" },
    ]);
    expect(page.data.title).toBe("稳定草稿");
    page.onUnload();
  });

  it("blocks editing after expiry and does not let B inherit unowned input", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 的草稿");
    expireSession();
    expect(page.data.draftEditable).toBe(false);
    editField(page, "title", "失效后输入");
    editField(page, "content", "失效后说明");
    expect(page.data.title).toBe("");
    expect(page.data.content).toBe("");
    page.setData({ title: "绕过控件残留", content: "不属于任何账号" });

    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.title).toBe("");
    expect(page.data.content).toBe("");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(false);
    expect(page.data.error).not.toBe("");

    editField(page, "title", "B 自己重新填写");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(hasMutation(CreateActiveDocument.toString())).toBe(true);
    page.onUnload();
  });

  it("preserves legal public route prefills for a first-time login", async () => {
    const page = await loadPage();
    page.onLoad({
      kind: "mahjong",
      storeId: "store-a",
      boardGameId: "game-route",
      boardGameName: encodeURIComponent("阿瓦隆"),
    });
    page.onShow();
    expect(wx.navigateTo).toHaveBeenCalledTimes(1);
    expect(page.data.draftEditable).toBe(false);
    editField(page, "title", "匿名不可编辑");
    expect(page.data.title).toBe("");

    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data).toMatchObject({
      kind: "mahjong",
      storeIdParam: "store-a",
      boardGameId: "game-route",
      boardGameName: "阿瓦隆",
      title: "",
      draftEditable: true,
    });
    page.onUnload();
  });

  it("shows a new account's store error after identity switch and clears it on retry", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 的草稿");

    saveToken("token-B");
    let failStores = true;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString() && failStores) {
        options.success({
          statusCode: 500,
          data: { message: "B 门店加载失败" },
        });
        return;
      }
      respond(options);
    });
    page.onShow();
    await vi.waitFor(() => expect(page.data.error).toContain("B 门店加载失败"));
    expect(page.data.title).toBe("");
    expect(page.draftOwner).toBe("token-B");
    expect(page.data.draftEditable).toBe(true);

    failStores = false;
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.error).toBe("");
    editField(page, "title", "B 的约局");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    const create = requests.find(
      (request) => request.data.query === CreateActiveDocument.toString(),
    );
    expect(create?.header?.Authorization).toBe("Bearer token-B");
    page.onUnload();
  });

  it("reloads stores after a direct submit notices an account switch", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 的草稿");
    const storesBefore = requests.filter(
      (request) => request.data.query === StoresDocument.toString(),
    ).length;

    saveToken("token-B");
    page.submit();
    await vi.waitFor(() =>
      expect(
        requests.filter(
          (request) => request.data.query === StoresDocument.toString(),
        ).length,
      ).toBeGreaterThan(storesBefore),
    );
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(false);
    expect(page.data.title).toBe("");

    editField(page, "title", "B 二次提交");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    const create = requests.find(
      (request) => request.data.query === CreateActiveDocument.toString(),
    );
    expect(create).toBeDefined();
    expect(create?.header?.Authorization).toBe("Bearer token-B");
    expect(JSON.stringify(create?.data)).toContain("B 二次提交");
    page.onUnload();
  });

  it("does not let an old session's late load error overwrite the new session", async () => {
    saveToken("token-A");
    const storeRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        storeRequests.push(options);
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(storeRequests).toHaveLength(1));

    saveToken("token-B");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: {
            data: { trpgStores: [{ id: "store-b", name: "B 的门店" }] },
          },
        });
        return;
      }
      respond(options);
    });
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(2));
    storeRequests[0].success({
      statusCode: 500,
      data: { message: "A 旧会话的迟到错误" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.error).toBe("");
    expect(page.data.stores).toEqual([
      { id: "", name: "不指定门店" },
      { id: "store-b", name: "B 的门店" },
    ]);
    page.onUnload();
  });

  it("does not let old detail A unlock editing while init B's stores are pending", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));

    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(2));
    held.active[0].success({
      statusCode: 200,
      data: activeDataWith("A 详情"),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.title).toBe("");
    expect(page.data.detailReady).toBe(false);
    expect(page.data.detailLoading).toBe(true);
    expect(page.data.detailFailed).toBe(false);
    editField(page, "title", "被旧详情解锁的输入");
    expect(page.data.title).toBe("");

    held.stores[1].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(2));
    held.active[1].success({
      statusCode: 200,
      data: activeDataWith("B 详情"),
    });
    await vi.waitFor(() => expect(page.data.title).toBe("B 详情"));
    expect(page.data.detailReady).toBe(true);
    page.onUnload();
  });

  it("does not let a late detail success clear the newer init's store failure", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));

    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(2));
    held.stores[1].success({
      statusCode: 500,
      data: { message: "门店 B 加载失败" },
    });
    await vi.waitFor(() =>
      expect(page.data.error).toContain("门店 B 加载失败"),
    );
    held.active[0].success({
      statusCode: 200,
      data: activeDataWith("旧详情 A"),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.error).toContain("门店 B 加载失败");
    expect(page.data.detailFailed).toBe(true);
    expect(page.data.detailReady).toBe(false);
    expect(page.data.detailLoading).toBe(false);
    expect(page.data.title).toBe("");
    page.onUnload();
  });

  it("does not let a stale detail failure end the newer init's loading", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));

    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(2));
    held.active[0].success({
      statusCode: 500,
      data: { message: "旧详情 A 加载失败" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.error).toBe("");
    expect(page.data.detailError).toBe("");
    expect(page.data.detailLoading).toBe(true);
    expect(page.data.detailFailed).toBe(false);
    expect(page.data.detailReady).toBe(false);
    expect(page.data.title).toBe("");

    held.stores[1].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(2));
    held.active[1].success({
      statusCode: 200,
      data: activeDataWith("B 详情"),
    });
    await vi.waitFor(() => expect(page.data.title).toBe("B 详情"));
    expect(page.data.detailReady).toBe(true);
    expect(page.data.detailLoading).toBe(false);
    page.onUnload();
  });

  it("only lets the latest of three overlapping onShow detail requests update the form", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));

    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(2));
    held.stores[1].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(2));

    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(3));
    held.active[1].success({
      statusCode: 200,
      data: activeDataWith("第二次详情"),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.title).toBe("");
    expect(page.data.detailReady).toBe(false);
    expect(page.data.detailLoading).toBe(true);
    held.active[0].success({
      statusCode: 500,
      data: { message: "第一次详情失败" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.error).toBe("");
    expect(page.data.detailFailed).toBe(false);
    expect(page.data.detailLoading).toBe(true);

    held.stores[2].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(3));
    held.active[2].success({
      statusCode: 200,
      data: activeDataWith("第三次详情"),
    });
    await vi.waitFor(() => expect(page.data.title).toBe("第三次详情"));
    expect(page.data.detailReady).toBe(true);
    expect(page.data.detailFailed).toBe(false);
    expect(page.data.detailLoading).toBe(false);
    page.onUnload();
  });

  it("does not let an old detail success change state after an identity switch", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));

    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(2));
    held.active[0].success({
      statusCode: 200,
      data: activeDataWith("A 迟到详情"),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.draftOwner).toBe("token-B");
    expect(page.data.editingId).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.detailReady).toBe(false);
    expect(page.data.detailLoading).toBe(false);
    page.onUnload();
  });

  it("ignores a detail response that arrives after the page is unloaded", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));
    page.onUnload();
    const before = JSON.stringify(page.data);
    held.active[0].success({
      statusCode: 200,
      data: activeDataWith("卸载后迟到详情"),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.stringify(page.data)).toBe(before);
  });

  it("preserves a null time and nullable fields when only the title changes", async () => {
    saveToken("token-A");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        options.success({
          statusCode: 200,
          data: activeDataWith("旧标题", {
            time: null,
            content: null,
            boardGame: null,
            format: null,
            kind: "board",
          }),
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("旧标题"));
    expect(page.data.time).toBe("");
    editField(page, "title", "只改标题");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(mutationInput(UpdateActiveDocument.toString())).toMatchObject({
      title: "只改标题",
      time: null,
      content: null,
      boardGameId: null,
      format: null,
      date: "2026-12-24",
      maxPlayers: 6,
    });
    page.onUnload();
  });

  it("preserves an explicit time when only the title changes", async () => {
    saveToken("token-A");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        options.success({
          statusCode: 200,
          data: activeDataWith("14:30 的约局", { time: "14:30" }),
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("14:30 的约局"));
    expect(page.data.time).toBe("14:30");
    editField(page, "title", "只改标题");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(mutationInput(UpdateActiveDocument.toString())).toMatchObject({
      time: "14:30",
      title: "只改标题",
    });
    page.onUnload();
  });

  it("submits a time the user explicitly selects", async () => {
    saveToken("token-A");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        options.success({
          statusCode: 200,
          data: activeDataWith("可修改时间的约局", { time: "14:30" }),
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("可修改时间的约局"));
    page.pick({
      currentTarget: { dataset: { key: "time" } },
      detail: { value: "20:15" },
    });
    expect(page.data.time).toBe("20:15");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(mutationInput(UpdateActiveDocument.toString())).toMatchObject({
      time: "20:15",
    });
    page.onUnload();
  });

  it("keeps the default time for a new active", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.time).toBe("19:00");
    editField(page, "title", "新约局");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(mutationInput(CreateActiveDocument.toString())).toMatchObject({
      title: "新约局",
      time: "19:00",
    });
    page.onUnload();
  });

  it("preserves original nullable fields after a failed detail load retries successfully", async () => {
    saveToken("token-A");
    let activeAttempts = 0;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        activeAttempts += 1;
        if (activeAttempts === 1) {
          options.success({
            statusCode: 500,
            data: { message: "详情加载失败" },
          });
          return;
        }
        options.success({
          statusCode: 200,
          data: activeDataWith("重试后的约局", {
            time: null,
            content: null,
            boardGame: null,
            format: null,
            kind: "board",
          }),
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.detailFailed).toBe(true));
    page.retryDetail();
    await vi.waitFor(() => expect(page.data.title).toBe("重试后的约局"));
    expect(page.data.time).toBe("");
    expect(page.data.detailReady).toBe(true);
    editField(page, "title", "重试后只改标题");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(mutationInput(UpdateActiveDocument.toString())).toMatchObject({
      time: null,
      content: null,
      boardGameId: null,
      format: null,
      title: "重试后只改标题",
    });
    page.onUnload();
  });

  it("shows a legacy mahjong null format as unset and blocks submission", async () => {
    saveToken("token-A");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        options.success({
          statusCode: 200,
          data: activeDataWith("未设置玩法的旧日麻局", {
            kind: "mahjong",
            format: null,
            time: null,
            maxPlayers: 4,
            content: null,
          }),
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() =>
      expect(page.data.title).toBe("未设置玩法的旧日麻局"),
    );
    const formats = page.data.formats as string[];
    expect(page.data.formatIndex).toBe(0);
    expect(formats[page.data.formatIndex]).toBe("未设置");
    editField(page, "title", "只改日麻标题");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(page.data.error).toContain("请选择东风或半庄");
    expect(hasMutation(UpdateActiveDocument.toString())).toBe(false);
    expect(formats[page.data.formatIndex]).toBe("未设置");
    expect(page.data.title).toBe("只改日麻标题");
    page.onUnload();
  });

  it("allows submitting a legacy mahjong after choosing 东风", async () => {
    saveToken("token-A");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        options.success({
          statusCode: 200,
          data: activeDataWith("待补选玩法的日麻局", {
            kind: "mahjong",
            format: null,
            time: null,
            maxPlayers: 4,
            content: null,
          }),
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("待补选玩法的日麻局"));
    editField(page, "title", "补选东风");
    page.pick({
      currentTarget: { dataset: { key: "formatIndex" } },
      detail: { value: "1" },
    });
    expect((page.data.formats as string[])[page.data.formatIndex]).toBe("东风");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(mutationInput(UpdateActiveDocument.toString())).toMatchObject({
      format: "东风",
      time: null,
      title: "补选东风",
    });
    page.onUnload();
  });

  it("allows submitting a legacy mahjong after choosing 半庄", async () => {
    saveToken("token-A");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        options.success({
          statusCode: 200,
          data: activeDataWith("另一局待补玩法日麻", {
            kind: "mahjong",
            format: null,
            time: null,
            maxPlayers: 4,
            content: null,
          }),
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("另一局待补玩法日麻"));
    editField(page, "title", "补选半庄");
    page.pick({
      currentTarget: { dataset: { key: "formatIndex" } },
      detail: { value: "2" },
    });
    expect((page.data.formats as string[])[page.data.formatIndex]).toBe("半庄");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(mutationInput(UpdateActiveDocument.toString())).toMatchObject({
      format: "半庄",
      time: null,
      title: "补选半庄",
    });
    page.onUnload();
  });

  it("keeps an existing valid mahjong format when only the title changes", async () => {
    saveToken("token-A");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === ActiveDocument.toString()) {
        options.success({
          statusCode: 200,
          data: activeDataWith("已有半庄玩法的日麻局", {
            kind: "mahjong",
            format: "半庄",
            time: null,
            maxPlayers: 4,
            content: null,
          }),
        });
        return;
      }
      respond(options);
    });
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() =>
      expect(page.data.title).toBe("已有半庄玩法的日麻局"),
    );
    expect((page.data.formats as string[])[page.data.formatIndex]).toBe("半庄");
    editField(page, "title", "只改标题");
    page.submit();
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(mutationInput(UpdateActiveDocument.toString())).toMatchObject({
      format: "半庄",
      time: null,
      title: "只改标题",
    });
    page.onUnload();
  });

  it("still clears session state when removing the pending pick cache throws", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 草稿");
    wx.removeStorageSync.mockImplementation(() => {
      throw new Error("cache remove failed");
    });
    expect(() => expireSession()).not.toThrow();
    expect(page.draftOwner).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.content).toBe("");
    expect(page.data.draftEditable).toBe(false);
    expect(page.data.detailFailed).toBe(false);
    expect(page.data.error).toContain("登录已过期");
    page.onUnload();
  });

  it("ignores a pending board game cache read failure during init", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "已加载草稿");
    const storeCallsBefore = requests.filter(
      (request) => request.data.query === StoresDocument.toString(),
    ).length;
    const getStorage = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "pending-board-game") throw new Error("cache read failed");
      return getStorage ? getStorage(key) : "";
    });
    page.onShow();
    await vi.waitFor(() =>
      expect(
        requests.filter(
          (request) => request.data.query === StoresDocument.toString(),
        ).length,
      ).toBe(storeCallsBefore + 1),
    );
    expect(page.data.title).toBe("已加载草稿");
    expect(page.data.error).toBe("");
    expect(page.data.draftEditable).toBe(true);
    page.onUnload();
  });

  it("offers manual re-login after repeated cancelled prompts without looping", async () => {
    const page = await loadPage();
    page.onLoad({
      kind: "mahjong",
      storeId: "store-a",
      boardGameId: "game-route",
      boardGameName: encodeURIComponent("阿瓦隆"),
    });
    page.onShow();
    await vi.waitFor(() => expect(wx.navigateTo).toHaveBeenCalledTimes(1));
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.draftEditable).toBe(false);
    page.onShow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    page.onShow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(wx.navigateTo).toHaveBeenCalledTimes(1);
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.loginOpening).toBe(false);
    expect(page.data).toMatchObject({
      kind: "mahjong",
      storeIdParam: "store-a",
      boardGameId: "game-route",
      boardGameName: "阿瓦隆",
    });
    page.onUnload();
  });

  it("opens one login page for repeated manual re-login taps and recovers after success", async () => {
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(wx.navigateTo).toHaveBeenCalledTimes(1));
    page.onShow();
    await vi.waitFor(() => expect(page.data.loginOpening).toBe(false));
    page.relogin();
    page.relogin();
    page.relogin();
    expect(wx.navigateTo).toHaveBeenCalledTimes(2);
    expect(page.data.loginOpening).toBe(true);
    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.loginRequired).toBe(false);
    expect(page.data.draftEditable).toBe(true);
    expect(page.data.loginOpening).toBe(false);
    editField(page, "title", "B 恢复后的约局");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    const create = requests.find(
      (request) => request.data.query === CreateActiveDocument.toString(),
    );
    expect(create?.header?.Authorization).toBe("Bearer token-B");
    page.onUnload();
  });

  it("recovers from an expired session through the manual login button", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 私有草稿");
    expireSession();
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.draftEditable).toBe(false);
    expect(page.data.title).toBe("");
    const navBefore = wx.navigateTo.mock.calls.length;
    page.relogin();
    expect(wx.navigateTo).toHaveBeenCalledTimes(navBefore + 1);
    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.loginRequired).toBe(false);
    expect(page.data.draftEditable).toBe(true);
    expect(page.data.title).toBe("");
    editField(page, "title", "B 自己的约局");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    page.onUnload();
  });

  it("shows a recoverable session-read error when entering the edit page", async () => {
    saveToken("token-A");
    failSessionRead();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.error).toContain("登录状态暂时无法读取");
    expect(page.data.detailLoading).toBe(false);
    expect(page.data.draftEditable).toBe(false);
    expect(wx.request).not.toHaveBeenCalled();
    expect(wx.navigateTo).not.toHaveBeenCalled();

    restoreStorageRead();
    await page.retrySession();
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    expect(page.data.sessionUnavailable).toBe(false);
    expect(page.data.detailReady).toBe(true);
    expect(page.data.error).toBe("");
    page.onUnload();
  });

  it("shows a recoverable session-read error while a store request is pending", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    failSessionRead();
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.error).toContain("登录状态暂时无法读取");
    expect(page.data.detailLoading).toBe(false);
    expect(page.data.draftEditable).toBe(false);
    expect(page.data.detailReady).toBe(false);

    restoreStorageRead();
    void page.retrySession();
    await vi.waitFor(() => expect(held.stores).toHaveLength(2));
    held.stores[1].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.sessionUnavailable).toBe(false);
    expect(page.data.error).toBe("");
    expect(page.data.draftEditable).toBe(true);
    page.onUnload();
  });

  it("ends loading with a session error when cache read fails during a pending detail request", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));
    failSessionRead();
    held.active[0].success({ statusCode: 200, data: activeResponse });
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.error).toContain("登录状态暂时无法读取");
    expect(page.data.detailLoading).toBe(false);
    expect(page.data.detailReady).toBe(false);
    expect(page.data.title).toBe("");

    restoreStorageRead();
    void page.retrySession();
    await vi.waitFor(() => expect(held.stores).toHaveLength(2));
    held.stores[1].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(2));
    held.active[1].success({ statusCode: 200, data: activeResponse });
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    expect(page.data.sessionUnavailable).toBe(false);
    expect(page.data.detailReady).toBe(true);
    expect(page.data.error).toBe("");
    page.onUnload();
  });

  it("ends loading with a session error when cache read fails during a detail failure callback", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));
    failSessionRead();
    held.active[0].success({
      statusCode: 500,
      data: { message: "详情请求失败" },
    });
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.error).toContain("登录状态暂时无法读取");
    expect(page.data.detailLoading).toBe(false);
    expect(page.data.detailReady).toBe(false);
    expect(page.data.detailFailed).toBe(false);
    expect(page.data.title).toBe("");
    restoreStorageRead();
    page.onUnload();
  });

  it("clears a draft and keeps the old session invalid when expiry also fails to read or delete storage", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 私有草稿");
    failSessionRead();
    wx.removeStorageSync.mockImplementation(() => {
      throw new Error("storage delete failed");
    });
    expect(() => expireSession()).not.toThrow();
    expect(page.data.title).toBe("");
    expect(page.data.draftEditable).toBe(false);
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.error).toContain("登录已过期");
    expect(page.draftOwner).toBe("");

    restoreStorageRead();
    wx.removeStorageSync.mockImplementation((key: string) =>
      storage.delete(key),
    );
    expect(token()).toBe("");
    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.loginRequired).toBe(false);
    expect(page.data.title).toBe("");
    editField(page, "title", "B 重新登录后的约局");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    const create = requests.find(
      (request) => request.data.query === CreateActiveDocument.toString(),
    );
    expect(create?.header?.Authorization).toBe("Bearer token-B");
    page.onUnload();
  });

  it("keeps one create mutation in flight across cache unavailability and session retry", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "唯一创建");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    failSessionRead();
    page.onShow();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.busy).toBe(true);
    page.onShow();
    page.onShow();
    expect(page.data.busy).toBe(true);

    restoreStorageRead();
    void page.retrySession();
    void page.retrySession();
    void page.retrySession();
    page.onShow();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.busy).toBe(true);
    page.submit();
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held.creates).toHaveLength(1);

    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "new-active" } } },
    });
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(1));
    expect(wx.redirectTo).toHaveBeenCalledWith(
      expect.objectContaining({ url: "/pages/active/index?id=new-active" }),
    );
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it("keeps one edit mutation in flight across cache unavailability and session retry", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    editField(page, "title", "编辑中的标题");
    page.submit();
    await vi.waitFor(() => expect(held.updates).toHaveLength(1));
    failSessionRead();
    page.onShow();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.busy).toBe(true);
    restoreStorageRead();
    void page.retrySession();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.title).toBe("编辑中的标题");
    expect(page.data.busy).toBe(true);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held.updates).toHaveLength(1);

    held.updates[0].success({
      statusCode: 200,
      data: { data: { updateActive: activeResponse.data.active } },
    });
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalledTimes(1));
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it("keeps create guidance when the original request fails after cache recovery", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "失败后核对");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    failSessionRead();
    page.onShow();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    restoreStorageRead();
    void page.retrySession();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 20));

    held.creates[0].success({
      statusCode: 500,
      data: { message: "创建服务失败" },
    });
    await vi.waitFor(() => expect(page.data.error).toContain("创建服务失败"));
    expect(page.data.error).toContain("我的约局");
    expect(page.data.busy).toBe(false);
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(held.creates).toHaveLength(1);

    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(2));
    held.creates[1].success({
      statusCode: 200,
      data: { data: { createActive: { id: "new-active-2" } } },
    });
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    page.onUnload();
  });

  it("releases the lock after a create timeout with My Actives guidance and no automatic replay", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "超时后的核对");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    failSessionRead();
    page.onShow();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    restoreStorageRead();
    void page.retrySession();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(held.creates[0].fail).toBeTypeOf("function");
    held.creates[0].fail?.();
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.error).toContain("我的约局");
    expect(page.data.busy).toBe(false);
    expect(held.creates).toHaveLength(1);
    expect(wx.redirectTo).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("does not let an old create response clear a new account's submission lock", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 创建等待");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));

    expireSession();
    expect(page.data.busy).toBe(false);
    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "B 新约局");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(2));
    expect(page.data.busy).toBe(true);

    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "old-active" } } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.busy).toBe(true);
    expect(wx.redirectTo).not.toHaveBeenCalled();
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held.creates).toHaveLength(2);

    held.creates[1].success({
      statusCode: 200,
      data: { data: { createActive: { id: "new-active-b" } } },
    });
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(1));
    expect(wx.redirectTo).toHaveBeenCalledWith(
      expect.objectContaining({ url: "/pages/active/index?id=new-active-b" }),
    );
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it("clears the old draft and ends loading when the session is replaced without an onShow", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));
    saveToken("token-B");
    held.active[0].success({ statusCode: 200, data: activeResponse });
    await vi.waitFor(() => expect(page.data.detailLoading).toBe(false));
    expect(page.draftOwner).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.editingId).toBe("");
    expect(page.data.detailReady).toBe(false);
    expect(page.data.error).toContain("登录已过期");
    page.onUnload();
  });

  it("keeps a create draft and lock after one transient session read failure", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "保留中的创建草稿");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));

    page.onShow();
    failSessionReadAfter(1);
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.title).toBe("保留中的创建草稿");
    expect(page.draftOwner).toBe("token-A");
    expect(page.data.busy).toBe(true);
    expect(page.mutationPending).toBe(true);
    expect(page.data.loginRequired).toBe(false);
    expect(page.data.error).toContain("登录状态暂时无法读取");

    void page.retrySession();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(false));
    page.submit();
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.creates).toHaveLength(1);
    expect(page.data.busy).toBe(true);
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "new-active" } } },
    });
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(1));
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it("keeps an edit draft and lock after one transient session read failure", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    editField(page, "title", "保留中的编辑草稿");
    page.submit();
    await vi.waitFor(() => expect(held.updates).toHaveLength(1));

    page.onShow();
    failSessionReadAfter(1);
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.title).toBe("保留中的编辑草稿");
    expect(page.draftOwner).toBe("token-A");
    expect(page.data.busy).toBe(true);
    expect(page.mutationPending).toBe(true);

    void page.retrySession();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(false));
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.updates).toHaveLength(1);
    held.updates[0].success({
      statusCode: 200,
      data: { data: { updateActive: activeResponse.data.active } },
    });
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalledTimes(1));
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it("keeps the draft when stores finish loading with one transient session read failure", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "门店完成时保留");
    page.onShow();
    failSessionReadAfter(1);
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.title).toBe("门店完成时保留");
    expect(page.draftOwner).toBe("token-A");
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it("keeps the draft when a detail success callback sees one transient read failure", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));
    held.active[0].success({ statusCode: 200, data: activeResponse });
    failSessionReadAfter(1);
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.draftOwner).toBe("token-A");
    expect(page.data.editingId).toBe("active-a");
    expect(page.data.title).toBe("A 的旧约局");
    expect(page.data.detailLoading).toBe(false);
    expect(page.data.loginRequired).toBe(false);
    page.onUnload();
  });

  it("keeps the draft when a detail failure callback sees one transient read failure", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(held.active).toHaveLength(1));
    held.active[0].success({
      statusCode: 500,
      data: { message: "详情加载失败" },
    });
    failSessionReadAfter(1);
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.draftOwner).toBe("token-A");
    expect(page.data.editingId).toBe("active-a");
    expect(page.data.detailLoading).toBe(false);
    expect(page.data.loginRequired).toBe(false);
    page.onUnload();
  });

  it("keeps the draft through alternating readable, unreadable and readable snapshots", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "交错读取后的草稿");
    setSessionReadPlan([
      "ok",
      "ok",
      "ok",
      "ok",
      "fail",
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
    ]);
    page.onShow();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.title).toBe("交错读取后的草稿");
    expect(page.draftOwner).toBe("token-A");
    void page.retrySession();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(false));
    expect(page.data.title).toBe("交错读取后的草稿");
    expect(page.draftOwner).toBe("token-A");
    page.onUnload();
  });

  it("keeps the created active after redirect failure and retries only navigation", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: { url: string; fail?: () => void }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "创建后导航失败");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));
    await vi.waitFor(() => expect(page.data.createCompleted).toBe(true));
    expect(redirects[0].url).toBe("/pages/active/index?id=created-1");
    page.submit();
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held.creates).toHaveLength(1);

    redirects[0].fail?.();
    await vi.waitFor(() => expect(page.data.navigationFailed).toBe(true));
    expect(page.data.error).toContain("已创建成功");
    expect(page.data.error).not.toContain("不确定");
    expect(page.data.busy).toBe(false);
    expect(page.data.draftEditable).toBe(false);
    editField(page, "title", "成功后不应编辑");
    expect(page.data.title).toBe("创建后导航失败");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held.creates).toHaveLength(1);

    wx.redirectTo.mockImplementation(() => {});
    page.retryNavigation();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(2));
    expect(wx.redirectTo.mock.calls[1]?.[0]).toMatchObject({
      url: "/pages/active/index?id=created-1",
    });
    expect(page.data.navigationFailed).toBe(false);
    expect(page.data.busy).toBe(false);
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("handles a synchronous redirect throw as a navigation failure", async () => {
    saveToken("token-A");
    const held = holdMutations();
    wx.redirectTo.mockImplementation(() => {
      throw new Error("redirect threw");
    });
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "同步跳转异常");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(page.data.navigationFailed).toBe(true));
    expect(page.data.error).toContain("已创建成功");
    expect(page.data.error).toContain("跳转失败");
    expect(page.data.busy).toBe(false);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held.creates).toHaveLength(1);
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    expect(page.navigationPending).toBe(false);
    wx.redirectTo.mockImplementation(() => {});
    page.retryNavigation();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(2));
    expect(page.navigationPending).toBe(true);
    expect(page.data.navigationFailed).toBe(false);
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("ignores a late navigation failure callback after unload", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: { url: string; fail?: () => void }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "卸载后的跳转回调");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));
    const before = JSON.stringify(page.data);
    page.onUnload();
    expect(page.createdActiveId).toBe("");
    redirects[0].fail?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.stringify(page.data)).toBe(before);
  });

  it("ignores a late navigation failure callback after an account switch", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: { url: string; fail?: () => void }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "切号后的跳转回调");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));

    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.createCompleted).toBe(false);
    const before = JSON.stringify(page.data);
    redirects[0].fail?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.stringify(page.data)).toBe(before);
    expect(page.data.navigationFailed).toBe(false);
    expect(page.data.error).toBe("");
    page.onUnload();
  });

  it("keeps the created active when the request-layer session read fails once", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "请求层单次读取失败");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    failSessionReadAfter(0);
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.createdActiveId).toBe("created-1");
    expect(page.data.createCompleted).toBe(true);
    expect(page.data.sessionUnavailable).toBe(false);
    expect(page.data.error).toBe("");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("keeps the created active when the page success check fails once before recovery", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "页面成功判断单次读取失败");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    failSessionReadAfter(1);
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-2" } } },
    });
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.createdActiveId).toBe("created-2");
    expect(page.data.createCompleted).toBe(true);
    expect(page.data.sessionUnavailable).toBe(false);
    expect(page.data.error).toBe("");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("keeps the created active when the finally read fails before recovery", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "finally 读取失败");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    setSessionReadPlan(["ok", "ok", "ok", "fail"]);
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-3" } } },
    });
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.createdActiveId).toBe("created-3");
    expect(page.data.createCompleted).toBe(true);
    expect(page.data.error).toContain("已创建成功");
    expect(page.data.busy).toBe(false);
    expect(held.creates).toHaveLength(1);
    expect(page.navigationPending).toBe(true);
    const firstRedirect = wx.redirectTo.mock.calls[0]?.[0] as {
      url?: string;
      fail?: () => void;
    };
    expect(firstRedirect.fail).toBeTypeOf("function");

    restoreStorageRead();
    void page.retrySession();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    expect(page.data.sessionUnavailable).toBe(false);
    expect(page.data.error).toBe("");
    expect(page.navigationPending).toBe(true);
    page.onShow();
    page.retryNavigation();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    expect(page.navigationPending).toBe(true);
    expect(held.creates).toHaveLength(1);

    firstRedirect.fail?.();
    await vi.waitFor(() => expect(page.data.navigationFailed).toBe(true));
    expect(page.navigationPending).toBe(false);
    expect(page.data.sessionUnavailable).toBe(false);
    page.retryNavigation();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(2));
    expect(wx.redirectTo.mock.calls[1]?.[0]).toMatchObject({
      url: "/pages/active/index?id=created-3",
    });
    expect(page.navigationPending).toBe(true);
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("keeps one created active through repeated read failures and recovery", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "连续读取失败");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    failSessionRead();
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-4" } } },
    });
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.createdActiveId).toBe("created-4");
    expect(page.data.createCompleted).toBe(true);
    expect(page.data.error).toContain("已创建成功");
    expect(page.data.error).not.toContain("不确定");
    expect(page.data.busy).toBe(false);
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(held.creates).toHaveLength(1);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held.creates).toHaveLength(1);

    restoreStorageRead();
    void page.retrySession();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(1));
    expect(wx.redirectTo.mock.calls[0]?.[0]).toMatchObject({
      url: "/pages/active/index?id=created-4",
    });
    page.submit();
    page.onShow();
    void page.retrySession();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.creates).toHaveLength(1);
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    page.onUnload();
  });

  it("does not let A's created result survive when B logs in during the success response", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "响应期间切换账号");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-a" } } },
    });
    saveToken("token-B");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(held.creates).toHaveLength(1);
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.draftOwner).toBe("token-B");
    expect(page.data.title).toBe("");
    page.onUnload();
  });

  it("clears the created success state when logout happens during the success response", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "响应期间退出");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-a" } } },
    });
    clearToken();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(page.draftOwner).toBe("");
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.error).toContain("登录已过期");
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("clears the created success state when the session expires during the success response", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "响应期间会话过期");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-a" } } },
    });
    expireSession();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(page.draftOwner).toBe("");
    expect(page.data.loginRequired).toBe(true);
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("invalidates the pending navigation when the account switches without an onShow", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: { url: string; fail?: () => void }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "切号后的旧导航回调");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));
    saveToken("token-B");
    redirects[0].fail?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(page.data.navigationFailed).toBe(false);
    expect(page.draftOwner).toBe("");
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    page.retryNavigation();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("does not retry an old created active after an account switch without an onShow", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: { url: string; fail?: () => void }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "切换账号后重试导航");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));
    redirects[0].fail?.();
    await vi.waitFor(() => expect(page.data.navigationFailed).toBe(true));
    saveToken("token-B");
    page.retryNavigation();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(page.data.navigationFailed).toBe(false);
    expect(page.draftOwner).toBe("");
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("invalidates a pending created active when retryNavigation is called after a direct account switch", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: { url: string; fail?: () => void }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "未失败导航前直接重试");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));
    saveToken("token-B");
    page.retryNavigation();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(page.data.navigationFailed).toBe(false);
    expect(page.draftOwner).toBe("");
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("clears the pending created navigation after logout during redirect", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: { url: string; fail?: () => void }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "退出后的旧导航");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));
    clearToken();
    redirects[0].fail?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(page.data.navigationFailed).toBe(false);
    expect(page.draftOwner).toBe("");
    expect(page.data.loginRequired).toBe(true);
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    page.retryNavigation();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    page.onUnload();
  });

  it("pauses a failed navigation while the session is unreadable and resumes on recovery", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: { url: string; fail?: () => void }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "导航失败时缓存不可读");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));
    await vi.waitFor(() => expect(page.data.createCompleted).toBe(true));
    failSessionRead();
    redirects[0].fail?.();
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.data.navigationFailed).toBe(false);
    expect(page.data.error).toContain("已创建成功");
    expect(page.createdActiveId).toBe("created-1");
    expect(wx.redirectTo).toHaveBeenCalledTimes(1);
    restoreStorageRead();
    page.retryNavigation();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(2));
    expect(wx.redirectTo.mock.calls[1]?.[0]).toMatchObject({
      url: "/pages/active/index?id=created-1",
    });
    expect(page.data.sessionUnavailable).toBe(false);
    expect(page.data.navigationFailed).toBe(false);
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("clears A's draft when B logs in before A's create response arrives", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 等待中的草稿");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    saveToken("token-B");
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-a" } } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.draftOwner).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.draftEditable).toBe(false);
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(page.createUncertain).toBe(false);
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.error).toContain("登录已过期");
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("clears A's draft when logout happens before A's create response arrives", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "退出时等待中的草稿");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    clearToken();
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-a" } } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.draftOwner).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.draftEditable).toBe(false);
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(page.createUncertain).toBe(false);
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.error).toContain("登录已过期");
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("clears A's draft when A's create request fails after a direct switch to B", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "失败前已切号");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    saveToken("token-B");
    held.creates[0].success({
      statusCode: 500,
      data: { message: "创建失败" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.draftOwner).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.draftEditable).toBe(false);
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(page.createUncertain).toBe(false);
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.error).toContain("登录已过期");
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("does not let A's late create response clear B's already initialized draft", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "A 等待中的草稿");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    saveToken("token-B");
    page.onShow();
    await vi.waitFor(() => expect(page.draftOwner).toBe("token-B"));
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "B 的新草稿");
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-a" } } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.draftOwner).toBe("token-B");
    expect(page.data.title).toBe("B 的新草稿");
    expect(page.data.draftEditable).toBe(true);
    expect(page.createdActiveId).toBe("");
    expect(page.data.createCompleted).toBe(false);
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("clears an edit draft when the account switches before the update response arrives", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    editField(page, "title", "A 编辑中的草稿");
    page.submit();
    await vi.waitFor(() => expect(held.updates).toHaveLength(1));
    saveToken("token-B");
    held.updates[0].success({
      statusCode: 200,
      data: { data: { updateActive: activeResponse.data.active } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.draftOwner).toBe("");
    expect(page.data.title).toBe("");
    expect(page.data.draftEditable).toBe(false);
    expect(page.data.loginRequired).toBe(true);
    expect(page.data.error).toContain("登录已过期");
    expect(wx.navigateBack).not.toHaveBeenCalled();
    expect(held.updates).toHaveLength(1);
    page.onUnload();
  });

  it("keeps an edit draft when the update response arrives while the session cache is unreadable", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const page = await loadPage();
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.title).toBe("A 的旧约局"));
    editField(page, "title", "缓存不可读的编辑草稿");
    page.submit();
    await vi.waitFor(() => expect(held.updates).toHaveLength(1));
    failSessionRead();
    held.updates[0].success({
      statusCode: 500,
      data: { message: "更新失败" },
    });
    await vi.waitFor(() => expect(page.data.sessionUnavailable).toBe(true));
    expect(page.draftOwner).toBe("token-A");
    expect(page.data.title).toBe("缓存不可读的编辑草稿");
    expect(page.data.draftEditable).toBe(false);
    expect(page.data.loginRequired).toBe(false);
    expect(page.data.busy).toBe(false);
    expect(wx.navigateBack).not.toHaveBeenCalled();
    page.onUnload();
  });

  it("keeps the new navigation pending when an old redirect callback arrives late", async () => {
    saveToken("token-A");
    const held = holdMutations();
    const redirects: {
      url: string;
      fail?: () => void;
      success?: () => void;
    }[] = [];
    wx.redirectTo.mockImplementation(
      (options: { url: string; fail?: () => void; success?: () => void }) => {
        redirects.push(options);
      },
    );
    const page = await loadPage();
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "旧导航回调不影响新导航");
    page.submit();
    await vi.waitFor(() => expect(held.creates).toHaveLength(1));
    held.creates[0].success({
      statusCode: 200,
      data: { data: { createActive: { id: "created-1" } } },
    });
    await vi.waitFor(() => expect(redirects).toHaveLength(1));
    expect(page.navigationPending).toBe(true);
    redirects[0].fail?.();
    await vi.waitFor(() => expect(page.data.navigationFailed).toBe(true));
    expect(page.navigationPending).toBe(false);
    page.retryNavigation();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalledTimes(2));
    expect(page.navigationPending).toBe(true);
    expect(page.data.navigationFailed).toBe(false);
    redirects[0].fail?.();
    redirects[0].success?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.navigationPending).toBe(true);
    expect(page.data.navigationFailed).toBe(false);
    expect(wx.redirectTo).toHaveBeenCalledTimes(2);
    expect(held.creates).toHaveLength(1);
    page.onUnload();
  });

  it("waits for a prefilled store to resolve before creating the active", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({
      kind: "board",
      storeId: "store-a",
      boardGameId: "game-route",
      boardGameName: encodeURIComponent("阿瓦隆"),
    });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    editField(page, "title", "预选门店待加载");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(page.data.error).toContain("正在加载门店");

    held.stores[0].success({ statusCode: 200, data: storesResponse });
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.storeIndex).toBe(1);
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(mutationInput(CreateActiveDocument.toString())).toMatchObject({
      storeId: "store-a",
      boardGameId: "game-route",
    });
    expect(held.stores).toHaveLength(1);
    page.onUnload();
  });

  it("allows an explicit no-store choice after the prefilled store list fails", async () => {
    saveToken("token-A");
    const held = holdStoresAndActive();
    const page = await loadPage();
    page.onLoad({
      kind: "board",
      storeId: "store-a",
      boardGameId: "game-route",
      boardGameName: encodeURIComponent("阿瓦隆"),
    });
    page.onShow();
    await vi.waitFor(() => expect(held.stores).toHaveLength(1));
    editField(page, "title", "门店失败后不指定门店");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(page.data.error).toContain("正在加载门店");

    held.stores[0].success({
      statusCode: 500,
      data: { message: "门店加载失败" },
    });
    await vi.waitFor(() => expect(page.data.error).toContain("门店加载失败"));
    expect(page.data.storeLoadFailed).toBe(true);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(page.data.error).toContain("不指定门店");

    page.chooseNoStore();
    page.submit();
    await vi.waitFor(() =>
      expect(hasMutation(CreateActiveDocument.toString())).toBe(true),
    );
    const input = mutationInput(CreateActiveDocument.toString());
    expect(input?.storeId).toBeUndefined();
    expect(input?.boardGameId).toBe("game-route");
    page.onUnload();
  });

  it("omits the hidden board game id when creating a mahjong active", async () => {
    saveToken("token-A");
    const page = await loadPage();
    page.onLoad({
      boardGameId: "game-route",
      boardGameName: encodeURIComponent("阿瓦隆"),
    });
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    page.pickKind({ currentTarget: { dataset: { kind: "mahjong" } } });
    editField(page, "title", "日麻不携带桌游 ID");
    page.submit();
    await vi.waitFor(() =>
      expect(hasMutation(CreateActiveDocument.toString())).toBe(true),
    );
    const input = mutationInput(CreateActiveDocument.toString());
    expect(input?.kind).toBe("mahjong");
    expect(input?.format).toBe("东风");
    expect(input).not.toHaveProperty("boardGameId");
    page.onUnload();
  });

  it("blocks creation when the prefilled store is missing from an empty store list", async () => {
    saveToken("token-A");
    const page = await loadPage();
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: { data: { trpgStores: [] } },
        });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.storesLoaded).toBe(true));
    expect(page.data.storePreselectMissing).toBe(true);
    expect(page.data.error).toContain("预选门店");
    editField(page, "title", "空门店列表不可默认创建");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    page.onUnload();
  });

  it("blocks creation when the prefilled store is absent from the returned stores", async () => {
    saveToken("token-A");
    const page = await loadPage();
    const onlyOther = {
      data: { trpgStores: [{ id: "store-b", name: "验收门店乙" }] },
    };
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({ statusCode: 200, data: onlyOther });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(2));
    expect(page.storesLoaded).toBe(true);
    expect(page.data.storePreselectMissing).toBe(true);
    expect(page.data.error).toContain("预选门店");
    expect(page.data.storeIndex).toBe(0);
    editField(page, "title", "预选门店未命中不可默认创建");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    page.onUnload();
  });

  it("allows switching to another valid store after the prefilled store is missing", async () => {
    saveToken("token-A");
    const page = await loadPage();
    const onlyOther = {
      data: { trpgStores: [{ id: "store-b", name: "验收门店乙" }] },
    };
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({ statusCode: 200, data: onlyOther });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.storePreselectMissing).toBe(true));
    editField(page, "title", "改选其他有效门店");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    expect(page.data.storePreselectMissing).toBe(false);
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(mutationInput(CreateActiveDocument.toString())).toMatchObject({
      storeId: "store-b",
    });
    page.onUnload();
  });

  it("allows an explicit no-store choice after the prefilled store is missing", async () => {
    saveToken("token-A");
    const page = await loadPage();
    const onlyOther = {
      data: { trpgStores: [{ id: "store-b", name: "验收门店乙" }] },
    };
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({ statusCode: 200, data: onlyOther });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.storePreselectMissing).toBe(true));
    editField(page, "title", "失效预选后选择不指定门店");
    page.chooseNoStore();
    expect(page.data.storePreselectMissing).toBe(false);
    page.submit();
    await vi.waitFor(() =>
      expect(hasMutation(CreateActiveDocument.toString())).toBe(true),
    );
    expect(
      mutationInput(CreateActiveDocument.toString())?.storeId,
    ).toBeUndefined();
    page.onUnload();
  });

  it("resolves the prefilled store after retrying a failed store load", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeAttempts = 0;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        storeAttempts += 1;
        if (storeAttempts === 1) {
          options.success({
            statusCode: 500,
            data: { message: "门店加载失败" },
          });
          return;
        }
        options.success({ statusCode: 200, data: storesResponse });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.error).toContain("门店加载失败"));
    expect(page.data.storeLoadFailed).toBe(true);
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.storeIndex).toBe(1);
    expect(page.data.storePreselectMissing).toBe(false);
    expect(page.data.storeLoadFailed).toBe(false);
    expect(page.data.error).toBe("");
    editField(page, "title", "重试后门店恢复");
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(mutationInput(CreateActiveDocument.toString())).toMatchObject({
      storeId: "store-a",
    });
    page.onUnload();
  });

  it("does not restore an invalid prefilled store on a later onShow", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeAttempts = 0;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        storeAttempts += 1;
        options.success(
          storeAttempts === 1
            ? { statusCode: 200, data: { data: { trpgStores: [] } } }
            : { statusCode: 200, data: storesResponse },
        );
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.storesLoaded).toBe(true));
    expect(page.data.storePreselectMissing).toBe(true);
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.storeIndex).toBe(0);
    expect(page.data.storePreselectMissing).toBe(true);
    expect(page.data.error).toContain("预选门店");
    editField(page, "title", "后续刷新不得恢复失效预选");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    page.onUnload();
  });

  it("blocks creation when a manually selected store disappears after a missing preselection", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-t"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-s" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.storePreselectMissing).toBe(true));
    editField(page, "title", "手动选择门店失效后阻止提交");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    expect(page.data.storeChoiceMissing).toBe(false);
    storeIds = [];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeChoiceMissing).toBe(true));
    expect(page.data.storeIndex).toBe(0);
    expect(page.data.error).toContain("所选门店");
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(page.data.error).toContain("所选门店");
    page.onUnload();
  });

  it("blocks creation when a replaced store disappears after a valid preselection", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-s", "store-t"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-s" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeIndex).toBe(1));
    editField(page, "title", "替换预选门店后失效阻止提交");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 2 },
    });
    storeIds = [];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeChoiceMissing).toBe(true));
    expect(page.data.storeIndex).toBe(0);
    expect(page.data.storePreselectMissing).toBe(false);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    page.onUnload();
  });

  it("blocks creation when a manually selected store disappears without a preselection", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-t"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(2));
    editField(page, "title", "无预选门店失效阻止提交");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    storeIds = [];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeChoiceMissing).toBe(true));
    expect(page.data.storeIndex).toBe(0);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    page.onUnload();
  });

  it("requires confirmation when a prefilled store disappears and later returns", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-a", "store-b"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeIndex).toBe(1));
    editField(page, "title", "预选门店失效后重新确认");
    storeIds = [];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storePreselectMissing).toBe(true));
    expect(page.data.storeIndex).toBe(0);
    storeIds = ["store-a", "store-b"];
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.storeIndex).toBe(0);
    expect(page.data.storePreselectMissing).toBe(true);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(page.data.error).toContain("预选门店");
    page.chooseNoStore();
    expect(page.data.storePreselectMissing).toBe(false);
    page.submit();
    await vi.waitFor(() =>
      expect(hasMutation(CreateActiveDocument.toString())).toBe(true),
    );
    expect(
      mutationInput(CreateActiveDocument.toString())?.storeId,
    ).toBeUndefined();
    page.onUnload();
  });

  it("requires confirmation when a manually selected store disappears and later returns", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-a", "store-b"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "手动选店失效后重新确认");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    expect(page.data.storeChoiceMissing).toBe(false);
    storeIds = [];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeChoiceMissing).toBe(true));
    expect(page.data.storeIndex).toBe(0);
    storeIds = ["store-a", "store-b"];
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.storeIndex).toBe(0);
    expect(page.data.storeChoiceMissing).toBe(true);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(page.data.error).toContain("所选门店");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    expect(page.data.storeChoiceMissing).toBe(false);
    page.submit();
    await vi.waitFor(() =>
      expect(hasMutation(CreateActiveDocument.toString())).toBe(true),
    );
    expect(mutationInput(CreateActiveDocument.toString())).toMatchObject({
      storeId: "store-a",
    });
    page.onUnload();
  });

  it("allows an explicit no-store choice after a selected store disappears and preserves it on refresh", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-t"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(2));
    editField(page, "title", "门店失效后明确不指定门店");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    storeIds = [];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeChoiceMissing).toBe(true));
    page.chooseNoStore();
    expect(page.data.storeChoiceMissing).toBe(false);
    storeIds = ["store-t", "store-u"];
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    expect(page.data.storeIndex).toBe(0);
    expect(page.data.storeChoiceMissing).toBe(false);
    page.submit();
    await vi.waitFor(() =>
      expect(hasMutation(CreateActiveDocument.toString())).toBe(true),
    );
    expect(
      mutationInput(CreateActiveDocument.toString())?.storeId,
    ).toBeUndefined();
    page.onUnload();
  });

  it("allows selecting another valid store after a selected store disappears", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-s", "store-t"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-s" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeIndex).toBe(1));
    editField(page, "title", "失效后改选其他门店");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 2 },
    });
    storeIds = ["store-u"];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeChoiceMissing).toBe(true));
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    expect(page.data.storeChoiceMissing).toBe(false);
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(mutationInput(CreateActiveDocument.toString())).toMatchObject({
      storeId: "store-u",
    });
    page.onUnload();
  });

  it("keeps the chosen store when a later store list only changes its order", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-t", "store-u"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "门店排序变化仍选已选门店");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    storeIds = ["store-u", "store-t"];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeIndex).toBe(2));
    expect(page.data.storeChoiceMissing).toBe(false);
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(mutationInput(CreateActiveDocument.toString())).toMatchObject({
      storeId: "store-t",
    });
    page.onUnload();
  });

  it("does not block editing an existing active when its store is no longer returned", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-a", "store-b"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({ id: "active-a" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.detailReady).toBe(true));
    expect(page.data.storeIndex).toBe(1);
    storeIds = ["store-b"];
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(2));
    expect(page.data.storePreselectMissing).toBe(false);
    expect(page.data.storeChoiceMissing).toBe(false);
    editField(page, "title", "编辑已有约局不因门店缺失被阻断");
    page.submit();
    await vi.waitFor(() =>
      expect(hasMutation(UpdateActiveDocument.toString())).toBe(true),
    );
    page.onUnload();
  });

  it("rejects a stale store index after the list shrinks and keeps the missing choice blocked", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-t"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(2));
    editField(page, "title", "旧索引不能静默变成不指定门店");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    storeIds = [];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeChoiceMissing).toBe(true));
    expect(page.data.storeIndex).toBe(0);
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    expect(page.data.error).toContain("门店选择无效");
    expect(page.data.storeChoiceMissing).toBe(true);
    expect(page.data.storeIndex).toBe(0);
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(page.data.error).toContain("所选门店");
    page.onUnload();
  });

  it("rejects negative, out-of-range, non-integer and invalid store indexes while keeping missing blocks", async () => {
    saveToken("token-A");
    const page = await loadPage();
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse([]),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({ storeId: "store-s" });
    page.onShow();
    await vi.waitFor(() => expect(page.data.storePreselectMissing).toBe(true));
    editField(page, "title", "非法门店索引不得清除预选缺失");
    const invalidValues: unknown[] = [
      -1,
      99,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "abc",
      "",
      " ",
      undefined,
      null,
      true,
    ];
    for (const value of invalidValues) {
      page.pick({
        currentTarget: { dataset: { key: "storeIndex" } },
        detail: { value: value as string | number },
      });
      expect(page.data.error).toContain("门店选择无效");
      expect(page.data.storePreselectMissing).toBe(true);
      expect(page.data.storeIndex).toBe(0);
    }
    page.submit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hasMutation(CreateActiveDocument.toString())).toBe(false);
    expect(page.data.error).toContain("预选门店");
    page.onUnload();
  });

  it("accepts a legal index zero as an explicit no-store choice after a selected store disappears", async () => {
    saveToken("token-A");
    const page = await loadPage();
    let storeIds = ["store-t"];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(storeIds),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(2));
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 1 },
    });
    storeIds = [];
    page.onShow();
    await vi.waitFor(() => expect(page.data.storeChoiceMissing).toBe(true));
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 0 },
    });
    expect(page.data.storeChoiceMissing).toBe(false);
    expect(page.data.error).toBe("");
    editField(page, "title", "合法零索引明确不指定门店");
    page.submit();
    await vi.waitFor(() =>
      expect(hasMutation(CreateActiveDocument.toString())).toBe(true),
    );
    expect(
      mutationInput(CreateActiveDocument.toString())?.storeId,
    ).toBeUndefined();
    page.onUnload();
  });

  it("still submits the store id chosen by a valid non-zero index", async () => {
    saveToken("token-A");
    const page = await loadPage();
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === StoresDocument.toString()) {
        options.success({
          statusCode: 200,
          data: storeListResponse(["store-t", "store-u"]),
        });
        return;
      }
      respond(options);
    });
    page.onLoad({});
    page.onShow();
    await vi.waitFor(() => expect(page.data.stores).toHaveLength(3));
    editField(page, "title", "合法索引选择对应门店");
    page.pick({
      currentTarget: { dataset: { key: "storeIndex" } },
      detail: { value: 2 },
    });
    page.submit();
    await vi.waitFor(() => expect(wx.redirectTo).toHaveBeenCalled());
    expect(mutationInput(CreateActiveDocument.toString())).toMatchObject({
      storeId: "store-u",
    });
    page.onUnload();
  });
});
