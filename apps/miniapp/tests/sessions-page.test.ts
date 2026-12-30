import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActivesDocument,
  SessionsDocument,
} from "../src/graphql/__generated__/operations";
import { clearToken, expireSession, saveToken } from "../src/services/client";

type RequestOptions = {
  data: { query?: string; variables?: Record<string, unknown> };
  success: (result: { statusCode: number; data: unknown }) => void;
  fail?: () => void;
};

const { wx, Page } = vi.hoisted(() => {
  const wx = {
    getStorageSync: vi.fn(),
    setStorageSync: vi.fn(),
    removeStorageSync: vi.fn(),
    request: vi.fn(),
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

type SessionSeed = {
  id: string;
  title: string;
  booking?: { status: string } | null;
};

type FeedCard = {
  id: string;
  bookingText: string;
  statusLabel: string;
  seatLabel: string;
};

type SessionsPage = {
  data: {
    sessions: Array<{ id: string; booking: { status: string } | null }>;
    actives: Array<{ id: string }>;
    feed: Array<{ cards: FeedCard[] }>;
    feedTotal: number;
    activesHasMore: boolean;
    error: string;
    busy: boolean;
  };
  activesOffset: number;
  load: (append: boolean, retry?: number) => Promise<void>;
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  onUnload: () => void;
};

const storage = new Map<string, string>();
let sessionSeeds: SessionSeed[] = [];
let activeSeeds: string[] = [];
let activeHasMore = false;
let autoRespond = true;
let requestLog: RequestOptions[] = [];
let template: Record<string, unknown> | undefined;

function sessionRow(seed: SessionSeed) {
  return {
    id: seed.id,
    title: seed.title,
    description: "",
    storeId: "store-1",
    storeName: "光谷天地店",
    address: null,
    tableName: null,
    hostName: "主持",
    moduleName: "",
    gameSystem: "COC",
    status: "published",
    startsAt: null,
    deadline: null,
    priorityUntil: null,
    durationMinutes: 240,
    sessionType: "test",
    feeCents: 0,
    minimum: 4,
    capacity: 6,
    remaining: 6,
    confirmedCount: 0,
    pendingCount: 0,
    interestedCount: 2,
    timeHint: "",
    tags: [],
    registrationOpen: true,
    booking: seed.booking ?? null,
  };
}

function activeRow(id: string) {
  return {
    id,
    title: `约局 ${id}`,
    kind: "board",
    format: null,
    date: "2026-12-30",
    time: "19:00",
    maxPlayers: 4,
    content: null,
    isGame: true,
    storeId: "store-1",
    creatorId: "p1",
    boardGame: null,
    isOfficial: false,
    publicCreator: { id: "p1", nickname: "主持", avatarUrl: null },
    registrations: [],
  };
}

function respond(options: RequestOptions) {
  if (options.data.query === SessionsDocument.toString()) {
    options.success({
      statusCode: 200,
      data: {
        data: {
          trpgStores: [
            {
              id: "store-1",
              name: "光谷天地店",
              address: null,
              upcoming: 0,
            },
          ],
          trpgSessions: {
            items: sessionSeeds.map(sessionRow),
            hasMore: false,
          },
        },
      },
    });
    return;
  }
  if (options.data.query === ActivesDocument.toString()) {
    options.success({
      statusCode: 200,
      data: {
        data: {
          actives: {
            items: activeSeeds.map(activeRow),
            pageInfo: { hasMore: activeHasMore, total: activeSeeds.length },
          },
        },
      },
    });
    return;
  }
  throw new Error("unexpected request");
}

async function loadSessionsPage(): Promise<SessionsPage> {
  if (!template) {
    await import("../src/pages/sessions/index");
    template = Page.mock.calls.at(-1)?.[0] as Record<string, unknown>;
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
  return page as unknown as SessionsPage;
}

function cards(page: SessionsPage): FeedCard[] {
  return page.data.feed.flatMap((group) => group.cards);
}

function cardFor(page: SessionsPage, id: string): FeedCard | undefined {
  return cards(page).find((card) => card.id === id);
}

async function openAs(token: string | null) {
  if (token) saveToken(token);
  const page = await loadSessionsPage();
  page.onLoad({});
  page.onShow();
  await vi.waitFor(() => expect(page.data.busy).toBe(false));
  await vi.waitFor(() =>
    expect(page.data.feedTotal).toBe(sessionSeeds.length + activeSeeds.length),
  );
  return page;
}

beforeEach(() => {
  vi.clearAllMocks();
  storage.clear();
  requestLog = [];
  autoRespond = true;
  sessionSeeds = [];
  activeSeeds = [];
  activeHasMore = false;
  wx.getStorageSync.mockImplementation((key: string) => storage.get(key) ?? "");
  wx.setStorageSync.mockImplementation((key: string, value: string) =>
    storage.set(key, value),
  );
  wx.removeStorageSync.mockImplementation((key: string) => storage.delete(key));
  wx.request.mockImplementation((options: RequestOptions) => {
    requestLog.push(options);
    if (autoRespond) respond(options);
  });
});

describe("home session cards show the current account's booking", () => {
  it("the page template renders bookingText next to the public recruitment status", () => {
    const wxml = readFileSync(
      new URL("../src/pages/sessions/index.wxml", import.meta.url),
      "utf8",
    );
    expect(wxml).toContain("item.bookingText");
    expect(wxml).toContain("item.statusLabel");
    expect(wxml).toContain("item.seatLabel");
    expect(wxml).toContain('wx:if="{{item.bookingText}}"');
  });

  it("labels the filter as TRPG-only and explains that meetups remain visible", () => {
    const wxml = readFileSync(
      new URL("../src/pages/sessions/index.wxml", import.meta.url),
      "utf8",
    );
    expect(wxml).toContain("{{filtersOpen ? '收起' : '跑团筛选'}}");
    expect(wxml).toContain("以上条件仅筛选跑团场次，桌游和日麻约局仍会显示。");
    expect(wxml).toContain("清除筛选");
    expect(wxml).toContain("应用筛选");
  });

  it("shows interested, pending and confirmed labels without losing the public status", async () => {
    sessionSeeds = [
      {
        id: "s-interested",
        title: "意向团",
        booking: { status: "interested" },
      },
      { id: "s-pending", title: "待审团", booking: { status: "pending" } },
      { id: "s-confirmed", title: "确认团", booking: { status: "confirmed" } },
    ];
    const page = await openAs("token-A");
    expect(cardFor(page, "s-interested")?.bookingText).toBe("已登记意向");
    expect(cardFor(page, "s-pending")?.bookingText).toBe("待门店审核");
    expect(cardFor(page, "s-confirmed")?.bookingText).toBe("报名已确认");
    expect(cardFor(page, "s-interested")?.statusLabel).toBe("时间待定");
    page.onUnload();
  });

  it("a guest sees no personal booking label", async () => {
    sessionSeeds = [
      { id: "s1", title: "测试团", booking: null },
      { id: "s2", title: "公开团", booking: null },
    ];
    const page = await openAs(null);
    expect(cards(page)).toHaveLength(2);
    expect(cards(page).every((card) => card.bookingText === "")).toBe(true);
    expect(
      cards(page).every((card) => card.seatLabel === "已有 2 人登记意向"),
    ).toBe(true);
    page.onUnload();
  });

  it("signing out clears old booking labels but keeps the public sessions", async () => {
    sessionSeeds = [
      { id: "s1", title: "测试团", booking: { status: "interested" } },
    ];
    const page = await openAs("token-A");
    expect(cardFor(page, "s1")?.bookingText).toBe("已登记意向");

    expireSession();

    expect(cardFor(page, "s1")).toMatchObject({
      bookingText: "",
      statusLabel: "时间待定",
    });
    expect(page.data.feedTotal).toBe(1);
    page.onUnload();
  });

  it("switching accounts clears the old booking before the new response arrives", async () => {
    sessionSeeds = [
      { id: "s1", title: "测试团", booking: { status: "interested" } },
    ];
    const page = await openAs("token-A");
    expect(cardFor(page, "s1")?.bookingText).toBe("已登记意向");

    saveToken("token-B");
    autoRespond = false;
    const before = requestLog.length;
    page.onShow();

    // The old account's label is gone synchronously; only the public card stays.
    expect(cardFor(page, "s1")).toMatchObject({
      bookingText: "",
      statusLabel: "时间待定",
    });
    expect(requestLog.length).toBeGreaterThan(before);

    sessionSeeds = [
      { id: "s1", title: "测试团", booking: { status: "confirmed" } },
    ];
    autoRespond = true;
    for (const request of requestLog.slice(before)) respond(request);
    await vi.waitFor(() =>
      expect(cardFor(page, "s1")?.bookingText).toBe("报名已确认"),
    );
    expect(cards(page).some((card) => card.bookingText === "已登记意向")).toBe(
      false,
    );
    page.onUnload();
  });

  it("a late response from the previous account is discarded and the new account is loaded", async () => {
    sessionSeeds = [
      { id: "s1", title: "测试团", booking: { status: "interested" } },
    ];
    const page = await openAs("token-A");

    // Start another load for account A, then switch accounts before it returns.
    autoRespond = false;
    const before = requestLog.length;
    page.onShow();
    saveToken("token-B");
    page.onShow();
    expect(cardFor(page, "s1")?.bookingText).toBe("");

    sessionSeeds = [
      { id: "s1", title: "测试团", booking: { status: "pending" } },
    ];
    autoRespond = true;
    // Resolve the pending A request with the old A payload (interested).
    const oldRequests = requestLog.slice(before);
    const staleSeed = [
      { id: "s1", title: "测试团", booking: { status: "interested" } },
    ];
    const previousSeeds = sessionSeeds;
    sessionSeeds = staleSeed;
    for (const request of oldRequests) respond(request);
    sessionSeeds = previousSeeds;

    // The stale response must be dropped, then the page reloads for account B.
    await vi.waitFor(() =>
      expect(cardFor(page, "s1")?.bookingText).toBe("待门店审核"),
    );
    expect(cards(page).some((card) => card.bookingText === "已登记意向")).toBe(
      false,
    );
    page.onUnload();
  });

  it("normal logout through clearToken clears the old booking immediately and reloads as a guest", async () => {
    sessionSeeds = [
      { id: "s1", title: "测试团", booking: { status: "interested" } },
    ];
    const page = await openAs("token-A");
    expect(cardFor(page, "s1")?.bookingText).toBe("已登记意向");

    clearToken();

    expect(cardFor(page, "s1")).toMatchObject({
      bookingText: "",
      statusLabel: "时间待定",
    });
    expect(page.data.feedTotal).toBe(1);

    sessionSeeds = [{ id: "s1", title: "测试团", booking: null }];
    page.onShow();
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(cardFor(page, "s1")?.bookingText).toBe("");
    expect(page.data.feedTotal).toBe(1);
    page.onUnload();
  });

  it("treats temporarily unreadable storage as unavailable rather than as an account change", async () => {
    sessionSeeds = [
      { id: "s1", title: "测试团", booking: { status: "interested" } },
    ];
    const page = await openAs("token-A");
    const originalGet = wx.getStorageSync.getMockImplementation();
    wx.getStorageSync.mockImplementation(() => {
      throw new Error("storage down");
    });

    page.onShow();
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.error).toContain("登录状态暂时无法读取");
    expect(cardFor(page, "s1")?.bookingText).toBe("已登记意向");
    expect(page.data.feedTotal).toBe(1);

    if (originalGet) wx.getStorageSync.mockImplementation(originalGet);
    page.onShow();
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.error).toBe("");
    page.onUnload();
  });

  it("limits automatic stale reloads to one even when the session keeps changing", async () => {
    sessionSeeds = [
      { id: "s1", title: "测试团", booking: { status: "interested" } },
    ];
    const page = await openAs("token-A");
    const before = requestLog.length;

    autoRespond = false;
    page.onShow();
    expect(requestLog.length).toBe(before + 2);

    saveToken("token-B");
    for (const request of requestLog.slice(before)) respond(request);
    await vi.waitFor(() => expect(requestLog.length).toBe(before + 4));

    saveToken("token-C");
    for (const request of requestLog.slice(before + 2)) respond(request);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await vi.waitFor(() => expect(page.data.busy).toBe(false));

    expect(requestLog.length).toBe(before + 4);
    page.onUnload();
  });
});

describe("home pagination offset commits only with the displayed page", () => {
  function activeIds(prefix: string, from: number, count: number): string[] {
    return Array.from(
      { length: count },
      (_, index) => `${prefix}-${from + index}`,
    );
  }

  it("keeps activesOffset unchanged when storage becomes unavailable before commit, then retries the same page", async () => {
    activeSeeds = activeIds("a", 0, 30);
    activeHasMore = true;
    const page = await openAs("token-A");
    expect(page.activesOffset).toBe(30);
    expect(page.data.actives).toHaveLength(30);

    autoRespond = false;
    activeSeeds = activeIds("a", 30, 30);
    const pending = page.load(true);
    const requests = requestLog.slice(-2);
    expect(requests).toHaveLength(2);
    for (const request of requests) respond(request);
    // Responses are parsed; the awaiting load has not resumed yet.
    const originalGet = wx.getStorageSync.getMockImplementation();
    wx.getStorageSync.mockImplementation(() => {
      throw new Error("storage down");
    });

    await pending;
    expect(page.data.error).toContain("登录状态暂时无法读取");
    expect(page.activesOffset).toBe(30);
    expect(page.data.actives).toHaveLength(30);
    expect(page.data.feedTotal).toBe(30);

    if (originalGet) wx.getStorageSync.mockImplementation(originalGet);
    autoRespond = true;
    await page.load(true);
    expect(page.activesOffset).toBe(60);
    expect(page.data.actives).toHaveLength(60);
    expect(page.data.feedTotal).toBe(60);
    expect(page.data.actives[30]?.id).toBe("a-30");
    expect(page.data.actives[0]?.id).toBe("a-0");
    page.onUnload();
  });

  it("does not advance activesOffset for a response discarded after the account changed", async () => {
    activeSeeds = activeIds("b", 0, 30);
    activeHasMore = true;
    const page = await openAs("token-A");
    expect(page.activesOffset).toBe(30);

    autoRespond = false;
    activeSeeds = activeIds("b", 30, 30);
    // Retry is already at the limit, so the stale result is simply discarded.
    const pending = page.load(true, 1);
    const requests = requestLog.slice(-2);
    for (const request of requests) respond(request);
    saveToken("token-B");
    await pending;

    expect(page.activesOffset).toBe(30);
    expect(page.data.actives).toHaveLength(30);
    expect(page.data.feedTotal).toBe(30);
    expect(page.data.error).toBe("");
    page.onUnload();
  });

  it("advances activesOffset exactly once after a successful paginated load", async () => {
    activeSeeds = activeIds("c", 0, 30);
    activeHasMore = true;
    const page = await openAs("token-A");
    expect(page.activesOffset).toBe(30);

    activeSeeds = activeIds("c", 30, 30);
    await page.load(true);

    expect(page.activesOffset).toBe(60);
    expect(page.data.actives).toHaveLength(60);
    expect(page.data.feedTotal).toBe(60);
    page.onUnload();
  });
});
