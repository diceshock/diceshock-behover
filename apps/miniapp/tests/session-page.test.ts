import { describe, expect, it, vi } from "vitest";
import { expireSession } from "../src/services/client";
import { sessionView } from "../src/utils/session";

const { Page } = vi.hoisted(() => {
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

describe("session detail session invalidation", () => {
  it("removes the personal booking state but keeps public session details", async () => {
    await import("../src/pages/session/index");
    const options = Page.mock.calls.at(-1)?.[0] as Record<string, unknown> & {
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
    const view = page as unknown as {
      data: {
        session: ReturnType<typeof sessionView> | null;
        error: string;
      };
      onLoad: (options: Record<string, string | undefined>) => void;
      onUnload: () => void;
    };
    view.onLoad({ id: "session-1" });
    view.data.session = sessionView({
      id: "session-1",
      title: "公开场次",
      description: "公开介绍",
      storeId: "store-1",
      storeName: "验收门店",
      address: null,
      tableName: null,
      hostName: "验收主持",
      moduleName: "模组",
      gameSystem: "DND5E",
      status: "published",
      startsAt: null,
      deadline: null,
      priorityUntil: null,
      durationMinutes: 240,
      sessionType: "commercial",
      feeCents: 11800,
      minimum: 1,
      capacity: 6,
      remaining: 5,
      confirmedCount: 1,
      pendingCount: 0,
      interestedCount: 2,
      timeHint: "",
      tags: [],
      registrationOpen: true,
      booking: { id: "reg-1", status: "rejected", reason: "名额已满" },
    });
    expect(view.data.session.bookingText).toBe("报名已退回");
    expireSession();
    expect(view.data.session).toMatchObject({
      id: "session-1",
      title: "公开场次",
      storeName: "验收门店",
      booking: undefined,
      bookingText: "",
      canJoin: true,
      canWithdraw: false,
    });
    expect(view.data.error).toBe("登录已过期，请重新登录");
    view.onUnload();
  });
});
