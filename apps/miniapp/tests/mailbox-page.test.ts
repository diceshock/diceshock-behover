import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MailDocument,
  SendMailDocument,
} from "../src/graphql/__generated__/operations";
import {
  clearToken,
  expireSession,
  graphql,
  saveToken,
} from "../src/services/client";

type RequestOptions = {
  header?: Record<string, string>;
  data: {
    query?: string;
    variables?: {
      kind?: string;
      message?: string;
      requestId?: string;
      offset?: number;
    };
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

type MailboxPage = {
  data: {
    kind: string;
    message: string;
    letters: { id: string }[];
    hasMore: boolean;
    sent: boolean;
    error: string;
    busy: boolean;
    sessionUnavailable: boolean;
  };
  onLoad: (options: Record<string, string | undefined>) => void;
  onShow: () => void;
  onUnload: () => void;
  input: (e: { detail: { value: string } }) => void;
  choose: (e: { currentTarget: { dataset: { kind: string } } }) => void;
  send: () => void;
  more: () => void;
  refresh: () => Promise<void> | void;
  ownerToken: string;
  ownerVersion: number;
  ownerStatus: "unknown" | "anonymous" | "authenticated";
  key: string | null;
  payload: string | null;
};

async function loadMailboxPage() {
  if (!optionsTemplate) {
    await import("../src/pages/mailbox/index");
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
  return page as unknown as MailboxPage;
}

function respondMail(options: RequestOptions, letters: object[] = []) {
  if (options.data.query === MailDocument.toString()) {
    options.success({ statusCode: 200, data: { data: { trpgMail: letters } } });
    return;
  }
  throw new Error("unexpected request");
}

function makeLetters(count: number, prefix: string) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    kind: "suggestion",
    message: `${prefix} 的旧来信`,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  storage.clear();
  requests = [];
  wx.getStorageSync.mockImplementation((key: string) => storage.get(key) ?? "");
  wx.setStorageSync.mockImplementation((key: string, value: string) =>
    storage.set(key, value),
  );
  wx.removeStorageSync.mockImplementation((key: string) => storage.delete(key));
  wx.navigateTo.mockImplementation(() => {});
  wx.request.mockImplementation((options: RequestOptions) => {
    requests.push(options);
    respondMail(
      options,
      storage.get("diceshock-miniapp-session")
        ? [{ id: "private-1", kind: "suggestion", message: "私有来信" }]
        : [],
    );
  });
});

describe("mailbox report draft", () => {
  it("keeps the anonymous report prefills when the page is shown again", async () => {
    const mailbox = await loadMailboxPage();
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

  it("keeps an anonymous report draft through anonymous 401/UNAUTHORIZED and login", async () => {
    const mailbox = await loadMailboxPage();
    // Same route parameters produced by active.report().
    mailbox.onLoad({ report: encodeURIComponent("周六桌游"), id: "game-1" });
    mailbox.onShow();
    expect(mailbox.data.message).toBe(
      "举报约局：周六桌游（约局 ID：game-1）。请说明问题：",
    );
    const draft =
      "举报约局：周六桌游（约局 ID：game-1）。请说明问题：有人恶意取消";
    mailbox.input({ detail: { value: draft } });

    mailbox.send();
    expect(wx.navigateTo).toHaveBeenCalledWith({
      url: "/pages/login/index",
    });
    expect(mailbox.data.message).toBe(draft);
    expect(mailbox.data.kind).toBe("report");

    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({ statusCode: 401, data: {} }),
    );
    await expect(graphql(MailDocument, { offset: 0 })).rejects.toThrow(
      "登录已过期",
    );
    expect(mailbox.data.message).toBe(draft);
    expect(mailbox.data.error).toBe("");

    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({
        statusCode: 200,
        data: {
          errors: [{ message: "未登录", extensions: { code: "UNAUTHORIZED" } }],
        },
      }),
    );
    await expect(graphql(MailDocument, { offset: 0 })).rejects.toThrow(
      "登录已过期",
    );
    expect(mailbox.data.message).toBe(draft);
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.error).toBe("");

    const loggedInRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      loggedInRequests.push(options);
      respondMail(options);
    });
    saveToken("token-B");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe(draft);
    expect(mailbox.data.kind).toBe("report");
    expect(loggedInRequests[0]?.header?.Authorization).toBe("Bearer token-B");
    mailbox.onUnload();
  });

  it("clears private letters and the private draft on real session expiry", async () => {
    saveToken("old-token");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "旧账户私有草稿" } });
    expireSession();
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.error).toBe("登录已过期，请重新登录");
    mailbox.onUnload();
  });

  it("clears A's private letters and draft when B logs in and B's refresh fails", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的私有草稿" } });
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === MailDocument.toString()) {
        options.success({
          statusCode: 500,
          data: { message: "A 刷新失败" },
        });
        return;
      }
      throw new Error("unexpected request");
    });
    await mailbox.refresh();
    await vi.waitFor(() => expect(mailbox.data.error).toContain("A 刷新失败"));
    expect(mailbox.data.letters).toHaveLength(1);

    saveToken("token-B");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === MailDocument.toString()) {
        options.success({
          statusCode: 500,
          data: { message: "B 刷新失败" },
        });
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.error).toContain("B 刷新失败"));
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.hasMore).toBe(false);
    expect(mailbox.data.sent).toBe(false);
    expect(mailbox.key).toBeNull();
    expect(mailbox.payload).toBeNull();
    mailbox.onUnload();
  });

  it("clears A's draft when B's refresh succeeds", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的私有草稿" } });

    saveToken("token-B");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      respondMail(options, [
        { id: "private-b", kind: "wish", message: "B 的来信" },
      ]);
    });
    mailbox.onShow();
    await vi.waitFor(() =>
      expect(mailbox.data.letters[0]?.id).toBe("private-b"),
    );
    expect(mailbox.data.message).toBe("");
    expect(mailbox.ownerToken).toBe("token-B");
    mailbox.onUnload();
  });

  it("refreshes ownership before loading B's letters through refresh()", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的私有草稿" } });

    saveToken("token-B");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      respondMail(options, [{ id: "private-b", kind: "wish", message: "B" }]);
    });
    await mailbox.refresh();
    await vi.waitFor(() =>
      expect(mailbox.data.letters[0]?.id).toBe("private-b"),
    );
    expect(mailbox.data.message).toBe("");
    expect(mailbox.ownerToken).toBe("token-B");
    mailbox.onUnload();
  });

  it("does not send A's private draft as B before onShow refreshes ownership", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的私有草稿" } });

    saveToken("token-B");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === MailDocument.toString()) {
        respondMail(options, []);
        return;
      }
      if (options.data.query === SendMailDocument.toString()) {
        options.success({
          statusCode: 200,
          data: { data: { sendTrpgMail: { success: true } } },
        });
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.send();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      requests.filter(
        (request) => request.data.query === SendMailDocument.toString(),
      ),
    ).toHaveLength(0);
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.error).not.toBe("");
    expect(mailbox.key).toBeNull();
    mailbox.onUnload();
  });

  it("clears private letters and draft on onShow after logout without an expiry event", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "退出前的私有草稿" } });
    clearToken();
    mailbox.onShow();
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.hasMore).toBe(false);
    expect(mailbox.key).toBeNull();
    mailbox.onUnload();
  });

  it("uses a new idempotency key and B's own draft after switching accounts", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的发送草稿" } });
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === SendMailDocument.toString()) {
        options.success({ statusCode: 500, data: { message: "发送失败" } });
        return;
      }
      respondMail(options, []);
    });
    mailbox.send();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    await vi.waitFor(() =>
      expect(
        requests.filter(
          (request) => request.data.query === SendMailDocument.toString(),
        ),
      ).toHaveLength(1),
    );
    const firstKey = requests.find(
      (request) => request.data.query === SendMailDocument.toString(),
    )?.data.variables?.requestId;

    saveToken("token-B");
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === SendMailDocument.toString()) {
        options.success({
          statusCode: 200,
          data: { data: { sendTrpgMail: { success: true } } },
        });
        return;
      }
      respondMail(options, []);
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.ownerToken).toBe("token-B"));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    mailbox.input({ detail: { value: "B 的发送草稿" } });
    mailbox.send();
    await vi.waitFor(() =>
      expect(
        requests.filter(
          (request) => request.data.query === SendMailDocument.toString(),
        ),
      ).toHaveLength(2),
    );
    const sends = requests.filter(
      (request) => request.data.query === SendMailDocument.toString(),
    );
    expect(sends[1].data.variables).toMatchObject({
      kind: "suggestion",
      message: "B 的发送草稿",
    });
    expect(sends[1].data.variables?.requestId).toBeTruthy();
    expect(sends[1].data.variables?.requestId).not.toBe(firstKey);
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    mailbox.onUnload();
  });

  it("clears A's letters and draft when the session changes while cache is unreadable", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的私有草稿" } });
    saveToken("token-B");
    let readable = false;
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "diceshock-miniapp-session" && !readable)
        throw new Error("login cache read failed");
      return original ? original(key) : "";
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.sessionUnavailable).toBe(true));
    expect(mailbox.ownerStatus).toBe("unknown");
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.error).toContain("登录状态暂时无法读取");
    readable = true;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      respondMail(options, [
        { id: "private-b", kind: "wish", message: "B 的来信" },
      ]);
    });
    mailbox.onShow();
    await vi.waitFor(() =>
      expect(mailbox.data.letters[0]?.id).toBe("private-b"),
    );
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.sessionUnavailable).toBe(false);
    mailbox.onUnload();
  });

  it("does not give an unconfirmed draft to B after the first mailbox read failed", async () => {
    saveToken("token-A");
    let readable = false;
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "diceshock-miniapp-session" && !readable)
        throw new Error("login cache read failed");
      return original ? original(key) : "";
    });
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.ownerStatus).toBe("unknown");
    mailbox.input({ detail: { value: "未确认归属的内容" } });
    expect(mailbox.data.message).toBe("");
    mailbox.data.message = "未确认归属的内容";
    saveToken("token-B");
    readable = true;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      respondMail(options, []);
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.sessionUnavailable).toBe(false));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.ownerStatus).toBe("authenticated");
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.error).toBe("");
    mailbox.send();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      requests.filter(
        (request) => request.data.query === SendMailDocument.toString(),
      ),
    ).toHaveLength(0);
    mailbox.onUnload();
  });

  it("restores the same account's draft after a temporary cache read failure", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "原账号草稿" } });
    let readable = false;
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "diceshock-miniapp-session" && !readable)
        throw new Error("login cache read failed");
      return original ? original(key) : "";
    });
    mailbox.onShow();
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.data.message).toBe("原账号草稿");
    expect(mailbox.data.letters).toHaveLength(1);
    readable = true;
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.sessionUnavailable).toBe(false));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe("原账号草稿");
    expect(mailbox.data.letters).toHaveLength(1);
    expect(mailbox.ownerStatus).toBe("authenticated");
    mailbox.onUnload();
  });

  it("keeps a confirmed anonymous report draft through an unreadable login transition", async () => {
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent("周六桌游"), id: "game-1" });
    mailbox.onShow();
    const prefill = mailbox.data.message;
    mailbox.input({ detail: { value: `${prefill}补充说明` } });
    const draft = mailbox.data.message;
    saveToken("token-B");
    let readable = false;
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "diceshock-miniapp-session" && !readable)
        throw new Error("login cache read failed");
      return original ? original(key) : "";
    });
    mailbox.onShow();
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.data.message).toBe(draft);
    readable = true;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      respondMail(options, []);
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.sessionUnavailable).toBe(false));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe(draft);
    expect(mailbox.data.kind).toBe("report");
    mailbox.onUnload();
  });

  it.each([
    "success",
    "failure",
  ] as const)("queues B's refresh after A's pending list request ends with %s", async (outcome) => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === MailDocument.toString()) {
        pending.push(options);
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    saveToken("token-B");
    mailbox.onShow();
    mailbox.onShow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pending).toHaveLength(1);
    if (outcome === "success") {
      pending[0].success({
        statusCode: 200,
        data: {
          data: {
            trpgMail: [
              { id: "a-letter", kind: "suggestion", message: "A 的来信" },
            ],
          },
        },
      });
    } else {
      pending[0].success({
        statusCode: 500,
        data: { message: "A 列表失败" },
      });
    }
    await vi.waitFor(() => expect(pending).toHaveLength(2), {
      timeout: 1500,
    });
    expect(pending[1].header?.Authorization).toBe("Bearer token-B");
    expect(mailbox.data.error).toBe("");
    pending[1].success({
      statusCode: 200,
      data: {
        data: {
          trpgMail: [{ id: "b-letter", kind: "wish", message: "B 的来信" }],
        },
      },
    });
    await vi.waitFor(() =>
      expect(mailbox.data.letters[0]?.id).toBe("b-letter"),
    );
    expect(mailbox.data.letters).toHaveLength(1);
    expect(mailbox.data.error).toBe("");
    expect(mailbox.data.busy).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(pending).toHaveLength(2);
    mailbox.onUnload();
  });

  it("does not write A's send success into B's page after an account switch", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    const mailRequests: RequestOptions[] = [];
    let pendingSend: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === SendMailDocument.toString()) {
        pendingSend = options;
        return;
      }
      if (options.data.query === MailDocument.toString()) {
        mailRequests.push(options);
        if (options.header?.Authorization?.includes("token-A")) {
          respondMail(options, [
            { id: "a-letter", kind: "suggestion", message: "A 的来信" },
          ]);
        } else {
          respondMail(options, [
            { id: "b-letter", kind: "wish", message: "B 的来信" },
          ]);
        }
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的待发送草稿" } });
    mailbox.send();
    await vi.waitFor(() => expect(pendingSend).toBeDefined());
    pendingSend?.success({
      statusCode: 200,
      data: { data: { sendTrpgMail: { success: true } } },
    });
    saveToken("token-B");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailRequests).toHaveLength(2), {
      timeout: 1500,
    });
    await vi.waitFor(() =>
      expect(mailbox.data.letters[0]?.id).toBe("b-letter"),
    );
    expect(mailbox.data.sent).toBe(false);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.key).toBeNull();
    expect(mailbox.payload).toBeNull();
    expect(mailbox.data.error).toBe("");
    expect(
      requests.filter(
        (request) => request.data.query === SendMailDocument.toString(),
      ),
    ).toHaveLength(1);
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    mailbox.onUnload();
  });

  it("discards A's late pagination and keeps B's new draft after a switch", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    const pending: RequestOptions[] = [];
    let firstMail = true;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query !== MailDocument.toString())
        throw new Error("unexpected request");
      if (firstMail) {
        firstMail = false;
        respondMail(
          options,
          Array.from({ length: 30 }, (_, index) => ({
            id: `a-${index}`,
            kind: "suggestion",
            message: "A 的旧来信",
          })),
        );
        return;
      }
      pending.push(options);
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(30));
    expect(mailbox.data.hasMore).toBe(true);
    mailbox.more();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    saveToken("token-B");
    mailbox.onShow();
    mailbox.input({ detail: { value: "B 的新草稿" } });
    expect(mailbox.data.message).toBe("B 的新草稿");
    pending[0].success({
      statusCode: 200,
      data: {
        data: {
          trpgMail: [
            { id: "a-more", kind: "suggestion", message: "A 的旧分页" },
          ],
        },
      },
    });
    await vi.waitFor(() => expect(pending).toHaveLength(2), {
      timeout: 1500,
    });
    expect(mailbox.data.message).toBe("B 的新草稿");
    expect(mailbox.data.letters).toEqual([]);
    pending[1].success({
      statusCode: 200,
      data: {
        data: {
          trpgMail: [{ id: "b-letter", kind: "wish", message: "B 的来信" }],
        },
      },
    });
    await vi.waitFor(() =>
      expect(mailbox.data.letters[0]?.id).toBe("b-letter"),
    );
    expect(mailbox.data.letters).toHaveLength(1);
    expect(mailbox.data.message).toBe("B 的新草稿");
    expect(mailbox.data.error).toBe("");
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    mailbox.onUnload();
  });

  it("reuses the idempotency key when retrying the same content for the same account", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "同一份内容" } });
    const sendRequests: RequestOptions[] = [];
    let sendAttempts = 0;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === SendMailDocument.toString()) {
        sendRequests.push(options);
        sendAttempts += 1;
        if (sendAttempts === 1) {
          options.success({ statusCode: 500, data: { message: "发送失败" } });
        } else {
          options.success({
            statusCode: 200,
            data: { data: { sendTrpgMail: { success: true } } },
          });
        }
        return;
      }
      respondMail(options, []);
    });
    mailbox.send();
    await vi.waitFor(() => expect(sendRequests).toHaveLength(1));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe("同一份内容");
    mailbox.send();
    await vi.waitFor(() => expect(sendRequests).toHaveLength(2));
    expect(sendRequests[0].data.variables?.requestId).toBeTruthy();
    expect(sendRequests[1].data.variables?.requestId).toBe(
      sendRequests[0].data.variables?.requestId,
    );
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.sent).toBe(true);
    mailbox.onUnload();
  });

  it.each([
    ["saveToken", "success"],
    ["saveToken", "failure"],
    ["clearToken", "success"],
    ["clearToken", "failure"],
  ] as const)("clears A's private page when a pending refresh returns after %s (%s)", async (switcher, outcome) => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    let firstMail = true;
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query !== MailDocument.toString())
        throw new Error("unexpected request");
      if (firstMail) {
        firstMail = false;
        respondMail(options, makeLetters(30, "a"));
        return;
      }
      pending.push(options);
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(30));
    mailbox.input({ detail: { value: "A 的私有草稿" } });
    void mailbox.refresh();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    if (switcher === "saveToken") saveToken("token-B");
    else clearToken();
    if (outcome === "success") {
      pending[0].success({
        statusCode: 200,
        data: { data: { trpgMail: makeLetters(30, "a-new") } },
      });
    } else {
      pending[0].success({
        statusCode: 500,
        data: { message: "A 列表失败" },
      });
    }
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.ownerStatus).toBe("unknown");
    expect(mailbox.ownerToken).toBe("");
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.hasMore).toBe(false);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.sent).toBe(false);
    expect(mailbox.data.error).toContain("登录状态已变化");
    expect(mailbox.key).toBeNull();
    expect(mailbox.payload).toBeNull();
    mailbox.onUnload();
  });

  it.each([
    ["saveToken", "success"],
    ["saveToken", "failure"],
    ["clearToken", "success"],
    ["clearToken", "failure"],
  ] as const)("clears A's private page when pending pagination returns after %s (%s)", async (switcher, outcome) => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    let firstMail = true;
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query !== MailDocument.toString())
        throw new Error("unexpected request");
      if (firstMail) {
        firstMail = false;
        respondMail(options, makeLetters(30, "a"));
        return;
      }
      pending.push(options);
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(30));
    expect(mailbox.data.hasMore).toBe(true);
    mailbox.input({ detail: { value: "A 的分页草稿" } });
    mailbox.more();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    if (switcher === "saveToken") saveToken("token-B");
    else clearToken();
    if (outcome === "success") {
      pending[0].success({
        statusCode: 200,
        data: { data: { trpgMail: makeLetters(30, "a-more") } },
      });
    } else {
      pending[0].success({
        statusCode: 500,
        data: { message: "A 分页失败" },
      });
    }
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.ownerStatus).toBe("unknown");
    expect(mailbox.ownerToken).toBe("");
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.hasMore).toBe(false);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.error).toContain("登录状态已变化");
    expect(mailbox.key).toBeNull();
    expect(mailbox.payload).toBeNull();
    mailbox.onUnload();
  });

  it.each([
    ["saveToken", "success"],
    ["saveToken", "failure"],
    ["clearToken", "success"],
    ["clearToken", "failure"],
  ] as const)("clears A's private page when a pending send returns after %s (%s)", async (switcher, outcome) => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    let pendingSend: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === SendMailDocument.toString()) {
        pendingSend = options;
        return;
      }
      if (options.data.query === MailDocument.toString()) {
        respondMail(options, makeLetters(1, "a"));
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的待发送草稿" } });
    mailbox.send();
    await vi.waitFor(() => expect(pendingSend).toBeDefined());
    if (switcher === "saveToken") saveToken("token-B");
    else clearToken();
    if (outcome === "success") {
      pendingSend?.success({
        statusCode: 200,
        data: { data: { sendTrpgMail: { success: true } } },
      });
    } else {
      pendingSend?.success({
        statusCode: 500,
        data: { message: "A 发送失败" },
      });
    }
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.ownerStatus).toBe("unknown");
    expect(mailbox.ownerToken).toBe("");
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.sent).toBe(false);
    expect(mailbox.data.error).toContain("登录状态已变化");
    expect(mailbox.key).toBeNull();
    expect(mailbox.payload).toBeNull();
    expect(
      requests.filter(
        (request) => request.data.query === SendMailDocument.toString(),
      ),
    ).toHaveLength(1);
    mailbox.onUnload();
  });

  it("hides private mail and preserves the draft when cache becomes unreadable during a list request", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    let firstMail = true;
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query !== MailDocument.toString())
        throw new Error("unexpected request");
      if (firstMail) {
        firstMail = false;
        respondMail(options, makeLetters(30, "a"));
        return;
      }
      pending.push(options);
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(30));
    mailbox.input({ detail: { value: "原账号草稿" } });
    void mailbox.refresh();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    let readable = true;
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "diceshock-miniapp-session" && !readable)
        throw new Error("login cache read failed");
      return original ? original(key) : "";
    });
    readable = false;
    pending[0].success({
      statusCode: 200,
      data: { data: { trpgMail: makeLetters(2, "refreshed") } },
    });
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.ownerStatus).toBe("authenticated");
    expect(mailbox.ownerToken).toBe("token-A");
    expect(mailbox.data.letters).toHaveLength(30);
    expect(mailbox.data.message).toBe("原账号草稿");
    expect(mailbox.data.error).toContain("登录状态暂时无法读取");
    readable = true;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === MailDocument.toString()) {
        respondMail(options, makeLetters(2, "recovered"));
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.sessionUnavailable).toBe(false));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.letters).toHaveLength(2);
    expect(mailbox.data.letters[0]?.id).toBe("recovered-0");
    expect(mailbox.data.message).toBe("原账号草稿");
    mailbox.onUnload();
  });

  it("hides private mail and preserves the draft when cache becomes unreadable during pagination", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    let firstMail = true;
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query !== MailDocument.toString())
        throw new Error("unexpected request");
      if (firstMail) {
        firstMail = false;
        respondMail(options, makeLetters(30, "a"));
        return;
      }
      pending.push(options);
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(30));
    mailbox.input({ detail: { value: "分页期间草稿" } });
    mailbox.more();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    let readable = true;
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "diceshock-miniapp-session" && !readable)
        throw new Error("login cache read failed");
      return original ? original(key) : "";
    });
    readable = false;
    pending[0].success({
      statusCode: 500,
      data: { message: "分页请求失败" },
    });
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.ownerStatus).toBe("authenticated");
    expect(mailbox.data.letters).toHaveLength(30);
    expect(mailbox.data.hasMore).toBe(true);
    expect(mailbox.data.message).toBe("分页期间草稿");
    expect(mailbox.data.error).toContain("登录状态暂时无法读取");
    readable = true;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === MailDocument.toString()) {
        respondMail(options, makeLetters(2, "recovered"));
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.sessionUnavailable).toBe(false));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe("分页期间草稿");
    mailbox.onUnload();
  });

  it("preserves the send draft and idempotency key when cache becomes unreadable during send", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    const sendRequests: RequestOptions[] = [];
    let pendingSend: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === SendMailDocument.toString()) {
        pendingSend = options;
        sendRequests.push(options);
        return;
      }
      if (options.data.query === MailDocument.toString()) {
        respondMail(options, makeLetters(1, "a"));
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的待重试草稿" } });
    mailbox.send();
    await vi.waitFor(() => expect(pendingSend).toBeDefined());
    const attemptedKey = sendRequests[0].data.variables?.requestId;
    expect(attemptedKey).toBeTruthy();
    expect(mailbox.key).toBe(attemptedKey);
    let readable = true;
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "diceshock-miniapp-session" && !readable)
        throw new Error("login cache read failed");
      return original ? original(key) : "";
    });
    readable = false;
    pendingSend?.success({
      statusCode: 200,
      data: { data: { sendTrpgMail: { success: true } } },
    });
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.sent).toBe(false);
    expect(mailbox.data.message).toBe("A 的待重试草稿");
    expect(mailbox.key).toBe(attemptedKey);
    expect(mailbox.payload).not.toBeNull();
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.ownerStatus).toBe("authenticated");
    expect(mailbox.data.error).toContain("登录状态暂时无法读取");
    readable = true;
    let retriedSend: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === SendMailDocument.toString()) {
        retriedSend = options;
        options.success({
          statusCode: 200,
          data: { data: { sendTrpgMail: { success: true } } },
        });
        return;
      }
      if (options.data.query === MailDocument.toString()) {
        respondMail(options, []);
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.sessionUnavailable).toBe(false));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe("A 的待重试草稿");
    expect(mailbox.key).toBe(attemptedKey);
    mailbox.send();
    await vi.waitFor(() => expect(retriedSend).toBeDefined());
    expect(retriedSend?.data.variables?.requestId).toBe(attemptedKey);
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.sent).toBe(true);
    mailbox.onUnload();
  });

  it("keeps B's new draft when A's pending send success arrives after B took over", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    const mailRequests: RequestOptions[] = [];
    let pendingSend: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === SendMailDocument.toString()) {
        pendingSend = options;
        return;
      }
      if (options.data.query === MailDocument.toString()) {
        mailRequests.push(options);
        if (options.header?.Authorization?.includes("token-A")) {
          respondMail(options, makeLetters(1, "a"));
        } else {
          respondMail(options, makeLetters(1, "b"));
        }
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: "A 的待发送草稿" } });
    mailbox.send();
    await vi.waitFor(() => expect(pendingSend).toBeDefined());
    saveToken("token-B");
    mailbox.onShow();
    mailbox.input({ detail: { value: "B 的新草稿" } });
    expect(mailbox.data.message).toBe("B 的新草稿");
    pendingSend?.success({
      statusCode: 200,
      data: { data: { sendTrpgMail: { success: true } } },
    });
    await vi.waitFor(() => expect(mailbox.data.letters[0]?.id).toBe("b-0"), {
      timeout: 1500,
    });
    expect(mailbox.data.letters).toHaveLength(1);
    expect(mailbox.data.message).toBe("B 的新草稿");
    expect(mailbox.data.sent).toBe(false);
    expect(mailbox.data.error).toBe("");
    expect(mailbox.ownerToken).toBe("token-B");
    expect(mailbox.key).toBeNull();
    expect(mailbox.payload).toBeNull();
    mailbox.onUnload();
  });

  it("does not send A's old pagination offset to B when more is tapped after a direct switch", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    let firstMail = true;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query !== MailDocument.toString())
        throw new Error("unexpected request");
      if (firstMail) {
        firstMail = false;
        respondMail(options, makeLetters(30, "a"));
        return;
      }
      respondMail(options, makeLetters(1, "b"));
    });
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(30));
    saveToken("token-B");
    mailbox.more();
    await vi.waitFor(() => expect(mailbox.data.letters[0]?.id).toBe("b-0"));
    const newMailRequests = requests.filter(
      (request) => request.data.query === MailDocument.toString(),
    );
    expect(newMailRequests).toHaveLength(2);
    expect(newMailRequests[1].data.variables?.offset).toBe(0);
    expect(newMailRequests[1].header?.Authorization).toBe("Bearer token-B");
    expect(mailbox.data.letters).toHaveLength(1);
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.hasMore).toBe(false);
    mailbox.onUnload();
  });

  const reportTitle = "周六桌游";
  const reportPrefill = `举报约局：${reportTitle}（约局 ID：game-1）。请说明问题：`;

  it("keeps the route report prefill when an already logged-in user opens it", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    mailbox.onUnload();
  });

  it("keeps the route report prefill when the first logged-in mail load fails and retries", async () => {
    saveToken("token-A");
    let mailAttempts = 0;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query !== MailDocument.toString())
        throw new Error("unexpected request");
      mailAttempts += 1;
      if (mailAttempts === 1) {
        options.success({ statusCode: 500, data: { message: "加载失败" } });
        return;
      }
      respondMail(options, []);
    });
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.error).toContain("加载失败"));
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.error).toBe("");
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    mailbox.onUnload();
  });

  it("restores the route report prefill after an initially unreadable session recovers for A", async () => {
    saveToken("token-A");
    let readable = false;
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    wx.getStorageSync.mockImplementation((key: string) => {
      if (key === "diceshock-miniapp-session" && !readable)
        throw new Error("login cache read failed");
      return original ? original(key) : "";
    });
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    expect(mailbox.data.sessionUnavailable).toBe(true);
    expect(mailbox.data.message).toBe(reportPrefill);
    readable = true;
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.sessionUnavailable).toBe(false));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    mailbox.onUnload();
  });

  it("keeps a confirmed anonymous report draft including manual additions after first login", async () => {
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    const draft = `${reportPrefill}补充说明`;
    mailbox.input({ detail: { value: draft } });
    saveToken("token-B");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe(draft);
    expect(mailbox.data.kind).toBe("report");
    mailbox.onUnload();
  });

  it("does not pass A's private report additions to B after a real account switch", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    const privateDraft = `${reportPrefill}A 的私人补充`;
    mailbox.input({ detail: { value: privateDraft } });
    saveToken("token-B");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    expect(mailbox.data.message).not.toContain("A 的私人补充");
    mailbox.onUnload();
  });

  it("does not synthesize report content for ordinary suggestion and wish forms", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    expect(mailbox.data.kind).toBe("suggestion");
    expect(mailbox.data.message).toBe("");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    mailbox.input({ detail: { value: "A 的建议草稿" } });
    mailbox.choose({ currentTarget: { dataset: { kind: "wish" } } });
    expect(mailbox.data.kind).toBe("wish");
    expect(mailbox.data.message).toBe("A 的建议草稿");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.kind).toBe("wish");
    expect(mailbox.data.message).toBe("A 的建议草稿");
    expect(mailbox.data.message).not.toContain("举报约局");
    saveToken("token-B");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe("");
    mailbox.onUnload();
  });

  it("restores only the public report prefill after a real session expiry", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    const privateDraft = `${reportPrefill}A 的私人补充`;
    mailbox.input({ detail: { value: privateDraft } });
    expect(mailbox.data.message).toBe(privateDraft);
    expireSession();
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    expect(mailbox.data.message).not.toContain("A 的私人补充");
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.sent).toBe(false);
    expect(mailbox.data.hasMore).toBe(false);
    expect(mailbox.data.error).toBe("登录已过期，请重新登录");
    expect(mailbox.data.sessionUnavailable).toBe(false);
    expect(mailbox.ownerStatus).toBe("anonymous");
    expect(mailbox.key).toBeNull();
    expect(mailbox.payload).toBeNull();
    mailbox.onUnload();
  });

  it("shows only the public report prefill after an HTTP 401 and re-login to the same account", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: `${reportPrefill}A 的私人补充` } });
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === MailDocument.toString()) {
        options.success({ statusCode: 401, data: {} });
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe(reportPrefill);
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.ownerStatus).toBe("anonymous");
    expect(mailbox.data.error).toContain("登录已过期");
    const after401: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      after401.push(options);
      if (options.data.query === MailDocument.toString()) {
        respondMail(options, makeLetters(1, "relogin"));
        return;
      }
      throw new Error("unexpected request");
    });
    saveToken("token-A");
    mailbox.onShow();
    await vi.waitFor(() =>
      expect(mailbox.data.letters[0]?.id).toBe("relogin-0"),
    );
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(after401[0]?.header?.Authorization).toBe("Bearer token-A");
    expect(mailbox.ownerStatus).toBe("authenticated");
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    expect(mailbox.data.error).toBe("");
    mailbox.onUnload();
  });

  it("shows only the public report prefill after GraphQL UNAUTHORIZED and re-login to another account", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: `${reportPrefill}A 的私人补充` } });
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query === MailDocument.toString()) {
        options.success({
          statusCode: 200,
          data: {
            errors: [
              {
                message: "未登录",
                extensions: { code: "UNAUTHORIZED" },
              },
            ],
          },
        });
        return;
      }
      throw new Error("unexpected request");
    });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.message).toBe(reportPrefill);
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.ownerStatus).toBe("anonymous");
    const nextAccountRequests: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      nextAccountRequests.push(options);
      if (options.data.query === MailDocument.toString()) {
        respondMail(options, makeLetters(1, "b"));
        return;
      }
      throw new Error("unexpected request");
    });
    saveToken("token-B");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters[0]?.id).toBe("b-0"));
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(nextAccountRequests[0]?.header?.Authorization).toBe(
      "Bearer token-B",
    );
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    expect(mailbox.data.message).not.toContain("A 的私人补充");
    expect(mailbox.ownerStatus).toBe("authenticated");
    expect(mailbox.data.error).toBe("");
    mailbox.onUnload();
  });

  it("clears an ordinary wish draft after session expiry without generating report content", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({});
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.choose({ currentTarget: { dataset: { kind: "wish" } } });
    mailbox.input({ detail: { value: "普通许愿草稿" } });
    expireSession();
    expect(mailbox.data.kind).toBe("wish");
    expect(mailbox.data.message).toBe("");
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.data.sent).toBe(false);
    expect(mailbox.data.hasMore).toBe(false);
    expect(mailbox.data.error).toBe("登录已过期，请重新登录");
    expect(mailbox.data.sessionUnavailable).toBe(false);
    expect(mailbox.key).toBeNull();
    expect(mailbox.payload).toBeNull();
    mailbox.onUnload();
  });

  it("keeps a fresh report supplement entered after expiry for the first login", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    mailbox.input({ detail: { value: `${reportPrefill}A 的旧补充` } });
    expireSession();
    expect(mailbox.data.message).toBe(reportPrefill);
    const expiredDraft = `${reportPrefill}失效后补充`;
    mailbox.input({ detail: { value: expiredDraft } });
    expect(mailbox.data.message).toBe(expiredDraft);
    saveToken("token-B");
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(expiredDraft);
    expect(mailbox.data.message).not.toContain("A 的旧补充");
    expect(mailbox.ownerStatus).toBe("authenticated");
    mailbox.onUnload();
  });

  it("does not let a late old-account request restore cleared private report text", async () => {
    saveToken("token-A");
    const mailbox = await loadMailboxPage();
    let firstMail = true;
    let pendingMail: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests.push(options);
      if (options.data.query !== MailDocument.toString())
        throw new Error("unexpected request");
      if (firstMail) {
        firstMail = false;
        respondMail(options, makeLetters(1, "a"));
        return;
      }
      pendingMail = options;
    });
    mailbox.onLoad({ report: encodeURIComponent(reportTitle), id: "game-1" });
    mailbox.onShow();
    await vi.waitFor(() => expect(mailbox.data.letters).toHaveLength(1));
    const privateDraft = `${reportPrefill}A 的私人补充`;
    mailbox.input({ detail: { value: privateDraft } });
    void mailbox.refresh();
    await vi.waitFor(() => expect(pendingMail).toBeDefined());
    expireSession();
    expect(mailbox.data.message).toBe(reportPrefill);
    expect(mailbox.data.letters).toEqual([]);
    pendingMail?.success({
      statusCode: 200,
      data: { data: { trpgMail: makeLetters(2, "late") } },
    });
    await vi.waitFor(() => expect(mailbox.data.busy).toBe(false));
    expect(mailbox.data.kind).toBe("report");
    expect(mailbox.data.message).toBe(reportPrefill);
    expect(mailbox.data.message).not.toContain("A 的私人补充");
    expect(mailbox.data.letters).toEqual([]);
    expect(mailbox.ownerStatus).toBe("anonymous");
    expect(mailbox.data.error).toContain("登录已过期");
    mailbox.onUnload();
  });
});
