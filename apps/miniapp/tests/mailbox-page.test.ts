import { describe, expect, it, vi } from "vitest";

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

type MailboxPage = {
  data: {
    kind: string;
    message: string;
    letters: unknown[];
    hasMore: boolean;
    sent: boolean;
    error: string;
  };
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  onUnload: () => void;
  input: (e: { detail: { value: string } }) => void;
};

describe("mailbox report draft", () => {
  it("keeps the anonymous report prefills when the page is shown again", async () => {
    await import("../src/pages/mailbox/index");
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
    const mailbox = page as unknown as MailboxPage;
    mailbox.onLoad({ report: encodeURIComponent("周六桌游"), id: "game-1" });
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(
      "举报约局：周六桌游（约局 ID：game-1）。请说明问题：",
    );
    mailbox.onShow();
    expect(mailbox.data.message).toBe(
      "举报约局：周六桌游（约局 ID：game-1）。请说明问题：",
    );
    mailbox.input({
      detail: { value: "举报约局：周六桌游。请说明问题：有人恶意取消" },
    });
    mailbox.onShow();
    expect(mailbox.data.message).toContain("有人恶意取消");
    expect(mailbox.data.kind).toBe("report");
    mailbox.onUnload();
  });
});
