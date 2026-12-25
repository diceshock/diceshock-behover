import { beforeEach, describe, expect, it, vi } from "vitest";
import { expireSession, saveToken } from "../src/services/client";

const { wx, Page } = vi.hoisted(() => {
  const wx = {
    getStorageSync: vi.fn(() => ""),
    setStorageSync: vi.fn(),
    removeStorageSync: vi.fn(),
    request: vi.fn(),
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

type RequestOptions = {
  data: { query?: string };
  success: (result: { statusCode: number; data: unknown }) => void;
};

const notification = {
  id: "notice-1",
  type: "registration",
  title: "报名已确认",
  body: "欢迎参加本周的团",
  link: "",
  readAt: null,
  createdAt: "2026-12-22T00:00:00.000Z",
};

let optionsTemplate: Record<string, unknown> | undefined;
async function loadPage() {
  if (!optionsTemplate) {
    await import("../src/pages/notifications/index");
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
  return page as unknown as {
    data: Record<string, unknown> & {
      items: { id: string; title: string }[];
      unread: number;
      hasMore: boolean;
      loggedIn: boolean;
      error: string;
      busy: boolean;
    };
    onLoad: () => void;
    onShow: () => void;
    onUnload: () => void;
    more: () => Promise<void>;
    readAll: () => Promise<void>;
  };
}

function respond(options: RequestOptions) {
  if (options.data.query?.includes("notificationUnreadCount")) {
    options.success({
      statusCode: 200,
      data: { data: { notificationUnreadCount: 1 } },
    });
    return;
  }
  if (options.data.query?.includes("markAllNotificationsRead")) {
    options.success({
      statusCode: 200,
      data: { data: { markAllNotificationsRead: { success: true } } },
    });
    return;
  }
  if (options.data.query?.includes("myNotifications")) {
    options.success({
      statusCode: 200,
      data: { data: { myNotifications: [notification] } },
    });
    return;
  }
  throw new Error("unexpected request");
}

beforeEach(() => {
  vi.clearAllMocks();
  wx.getStorageSync.mockReturnValue("");
  wx.request.mockImplementation(respond);
});

describe("notifications session invalidation", () => {
  it("clears loaded notifications and shows login when mark-all-read returns 401", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.items).toHaveLength(1));
    await vi.waitFor(() => expect(page.data.busy).toBe(false));

    wx.request.mockImplementation((options: RequestOptions) => {
      if (options.data.query?.includes("markAllNotificationsRead")) {
        options.success({ statusCode: 401, data: {} });
        return;
      }
      respond(options);
    });
    await page.readAll();
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.items).toEqual([]);
    expect(page.data.unread).toBe(0);
    expect(page.data.hasMore).toBe(false);
    expect(page.data.error).toBe("登录已过期，请重新登录");
    expect(wx.removeStorageSync).toHaveBeenCalled();
    page.onUnload();
  });

  it("does not let a stale notifications response refill the list after expiry", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.items).toHaveLength(1));
    await vi.waitFor(() => expect(page.data.busy).toBe(false));

    let pendingMore: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      pendingMore = options;
    });
    const more = page.more();
    await vi.waitFor(() => expect(pendingMore).toBeDefined());
    expireSession();
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.items).toEqual([]);
    pendingMore?.success({
      statusCode: 200,
      data: { data: { myNotifications: [notification] } },
    });
    await more;
    expect(page.data.items).toEqual([]);
    expect(page.data.loggedIn).toBe(false);
    page.onUnload();
  });
});
