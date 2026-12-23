import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveToken, token } from "../src/services/client";

const { wx, Page } = vi.hoisted(() => {
  const wx = {
    getStorageSync: vi.fn(() => ""),
    setStorageSync: vi.fn(),
    removeStorageSync: vi.fn(),
    request: vi.fn(),
    uploadFile: vi.fn(),
    scanCode: vi.fn(),
    showModal: vi.fn(),
    showToast: vi.fn(),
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

let optionsTemplate: Record<string, unknown> | undefined;
async function loadAccountPage() {
  if (!optionsTemplate) {
    await import("../src/pages/account/index");
    optionsTemplate = Page.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  }
  const options = optionsTemplate as Record<string, unknown> & {
    data: Record<string, unknown>;
    run: (task: () => Promise<unknown>) => Promise<void>;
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
      loggedIn: boolean;
      profile: Record<string, unknown> | null;
      records: unknown[];
      hasMore: boolean;
      nicknameDraft: string;
      error: string;
      busy: boolean;
    };
    onLoad: () => void;
    onShow: () => void;
    onUnload: () => void;
    reload: () => Promise<void>;
    chooseAvatar: (e: { detail: { avatarUrl?: string } }) => void;
    scanLogin: () => void;
    logout: () => Promise<void>;
    saveNickname: () => void;
  };
}

type RequestOptions = {
  data: { query?: string };
  success: (result: { statusCode: number; data: object }) => void;
};

let mode: "ok" | "401" | "unauthorized" = "ok";

function respond(options: RequestOptions) {
  if (mode === "401") {
    options.success({ statusCode: 401, data: {} });
    return;
  }
  if (mode === "unauthorized") {
    options.success({
      statusCode: 200,
      data: {
        errors: [{ message: "未登录", extensions: { code: "UNAUTHORIZED" } }],
      },
    });
    return;
  }
  if (options.data.query?.includes("trpgProfile")) {
    options.success({
      statusCode: 200,
      data: {
        data: {
          trpgProfile: {
            id: "p1",
            nickname: "旧昵称",
            avatarUrl: "",
            balanceCents: 12300,
            points: 88,
            canHost: false,
            canManage: false,
          },
        },
      },
    });
    return;
  }
  options.success({
    statusCode: 200,
    data: { data: { trpgMyRecords: { items: [], hasMore: false } } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mode = "ok";
  wx.getStorageSync.mockReturnValue("");
  wx.request.mockImplementation(respond);
});

describe("miniapp account page auth invalidation", () => {
  it.each([
    "401",
    "unauthorized",
  ] as const)("clears old profile, balance, points and records on %s", async (failure) => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    expect(page.data.profile).toMatchObject({
      nickname: "旧昵称",
      balanceText: "123.00",
      points: 88,
    });
    mode = failure;
    await page.reload();
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.profile).toBeNull();
    expect(page.data.records).toEqual([]);
    expect(page.data.hasMore).toBe(false);
    expect(page.data.nicknameDraft).toBe("");
    expect(page.data.error).toContain("登录已过期");
    expect(wx.removeStorageSync).toHaveBeenCalled();
    page.onUnload();
  });

  it("ignores an in-flight profile response after auth invalidation", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    const work = page.reload();
    await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
    mode = "401";
    wx.request.mockImplementation(respond);
    // Trigger auth invalidation while the first profile request is still open.
    const { expireSession } = await import("../src/services/client");
    expireSession();
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.profile).toBeNull();
    // Now the stale success arrives; it must not restore the old profile.
    pending[0].success({
      statusCode: 200,
      data: {
        data: {
          trpgProfile: {
            id: "p1",
            nickname: "旧昵称",
            avatarUrl: "",
            balanceCents: 12300,
            points: 88,
            canHost: false,
            canManage: false,
          },
        },
      },
    });
    await work;
    expect(page.data.profile).toBeNull();
    expect(page.data.loggedIn).toBe(false);
    page.onUnload();
  });

  it.each([
    "",
    "not-json",
    "{bad",
    '{"url":"/cdn/a.png"}',
  ])("clears account data when avatar upload returns an invalid 401 body: %j", async (body) => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    wx.uploadFile.mockImplementation(
      (options: {
        success: (result: { statusCode: number; data: string }) => void;
      }) => options.success({ statusCode: 401, data: body }),
    );
    page.chooseAvatar({ detail: { avatarUrl: "/tmp/avatar.png" } });
    await vi.waitFor(() => expect(page.data.loggedIn).toBe(false));
    expect(page.data.profile).toBeNull();
    expect(page.data.records).toEqual([]);
    expect(page.data.nicknameDraft).toBe("");
    expect(page.data.error).toContain("登录已过期");
    page.onUnload();
  });

  it("reloads again when onShow fires during an in-flight profile request", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    page.onShow();
    await vi.waitFor(() => expect(pending.length).toBe(1));
    page.onShow();
    wx.request.mockImplementation(respond);
    pending[0].success({
      statusCode: 200,
      data: {
        data: {
          trpgProfile: {
            id: "p1",
            nickname: "过期昵称",
            avatarUrl: "",
            balanceCents: 1,
            points: 1,
            canHost: false,
            canManage: false,
          },
        },
      },
    });
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.profile?.nickname).toBe("旧昵称"));
    expect(wx.request.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(page.data.loggedIn).toBe(true);
    expect(page.data.error).toBe("");
    page.onUnload();
  });

  it("reloads again when onShow fires while records are loading", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    let recordsPending: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      if (options.data.query?.includes("trpgProfile")) {
        respond(options);
      } else {
        recordsPending = options;
      }
    });
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(recordsPending).toBeDefined());
    page.onShow();
    wx.request.mockImplementation(respond);
    recordsPending?.success({
      statusCode: 200,
      data: { data: { trpgMyRecords: { items: [], hasMore: false } } },
    });
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.error).toBe(""));
    expect(wx.request.mock.calls.length).toBeGreaterThanOrEqual(4);
    page.onUnload();
  });

  it.each([
    500, 200,
  ])("clears busy after an asynchronous null avatar response %i and allows retry", async (status) => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    wx.uploadFile.mockImplementation(
      (options: {
        success: (result: { statusCode: number; data: string }) => void;
      }) =>
        setTimeout(
          () => options.success({ statusCode: status, data: "null" }),
          0,
        ),
    );
    page.chooseAvatar({ detail: { avatarUrl: "/tmp/a.png" } });
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.error).toContain("头像上传失败");
    expect(wx.uploadFile).toHaveBeenCalledTimes(1);
    wx.uploadFile.mockImplementation(
      (options: {
        success: (result: { statusCode: number; data: string }) => void;
      }) =>
        setTimeout(
          () =>
            options.success({
              statusCode: 200,
              data: '{"url":"/cdn/new-avatar.png"}',
            }),
          0,
        ),
    );
    wx.request.mockImplementation((options: RequestOptions) => {
      if (options.data.query?.includes("trpgProfile")) {
        options.success({
          statusCode: 200,
          data: {
            data: {
              trpgProfile: {
                id: "p1",
                nickname: "旧昵称",
                avatarUrl: "/cdn/new-avatar.png",
                balanceCents: 12300,
                points: 88,
                canHost: false,
                canManage: false,
              },
            },
          },
        });
        return;
      }
      respond(options);
    });
    page.chooseAvatar({ detail: { avatarUrl: "/tmp/b.png" } });
    await vi.waitFor(() =>
      expect(page.data.profile?.avatarUrl).toBe(
        "https://example.test/cdn/new-avatar.png",
      ),
    );
    expect(page.data.busy).toBe(false);
    expect(page.data.error).toBe("");
    expect(wx.uploadFile).toHaveBeenCalledTimes(2);
    page.onUnload();
  });

  it("does not show login-success modal when QR confirmation fails", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    wx.scanCode.mockImplementation(
      (options: { success: (result: { result: string }) => void }) =>
        options.success({ result: "ds-login:qr-1" }),
    );
    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({ statusCode: 403, data: { message: "二维码已过期" } }),
    );
    page.scanLogin();
    await vi.waitFor(() => expect(page.data.error).toContain("二维码已过期"));
    expect(wx.showModal).not.toHaveBeenCalled();
    page.onUnload();
  });

  it.each([
    ["empty", ""],
    ["null", null],
    ["missing", undefined],
  ])("treats logout HTTP 204 %s response as success", async (_name, data) => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    wx.request.mockImplementation(
      (options: {
        success: (result: { statusCode: number; data: unknown }) => void;
      }) => setTimeout(() => options.success({ statusCode: 204, data }), 0),
    );
    page.logout();
    await vi.waitFor(() => expect(page.data.loggedIn).toBe(false));
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.profile).toBeNull();
    expect(page.data.records).toEqual([]);
    expect(page.data.error).toBe("");
    expect(page.data.busy).toBe(false);
    expect(wx.removeStorageSync).toHaveBeenCalled();
    page.onUnload();
  });

  it.each([
    ["204", { statusCode: 204, data: "" }, ""],
    ["500", { statusCode: 500, data: { message: "退出失败" } }, "退出失败"],
  ] as const)("does not refresh after logout %s when onShow fires while logout is pending", async (_name, response, expectedError) => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    const callsBeforeLogout = wx.request.mock.calls.length;
    let pendingLogout: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      pendingLogout = options;
    });
    page.logout();
    await vi.waitFor(() => expect(pendingLogout).toBeDefined());
    page.onShow();
    pendingLogout?.success({
      statusCode: response.statusCode,
      data: response.data as unknown as RequestOptions["data"],
    });
    await vi.waitFor(() => expect(page.data.loggedIn).toBe(false));
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(wx.request.mock.calls.length).toBe(callsBeforeLogout + 1);
    expect(page.data.error).toBe(expectedError);
    expect(page.data.profile).toBeNull();
    expect(page.data.records).toEqual([]);
    page.onUnload();
  });

  it("keeps the logout error when HTTP 500 fails asynchronously", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    wx.request.mockImplementation(
      (options: {
        success: (result: { statusCode: number; data: object }) => void;
      }) =>
        setTimeout(
          () =>
            options.success({
              statusCode: 500,
              data: { message: "退出失败" },
            }),
          0,
        ),
    );
    page.logout();
    await vi.waitFor(() => expect(page.data.loggedIn).toBe(false));
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.profile).toBeNull();
    expect(page.data.records).toEqual([]);
    expect(page.data.error).toBe("退出失败");
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it.each([
    ["204", { statusCode: 204, data: "" }],
    ["500", { statusCode: 500, data: { message: "退出失败" } }],
  ] as const)("does not clear a newer session when a late logout %s resolves", async (_name, response) => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    let pendingLogout: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      pendingLogout = options;
    });
    page.logout();
    await vi.waitFor(() => expect(pendingLogout).toBeDefined());
    wx.removeStorageSync.mockClear();
    saveToken("new-token");
    wx.getStorageSync.mockReturnValue("new-token");
    page.onUnload();
    pendingLogout?.success({
      statusCode: response.statusCode,
      data: response.data as unknown as RequestOptions["data"],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(wx.removeStorageSync).not.toHaveBeenCalled();
    expect(token()).toBe("new-token");
  });

  it("rejects null GraphQL query data asynchronously and allows retry", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    wx.request.mockImplementation((options: RequestOptions) =>
      setTimeout(
        () => options.success({ statusCode: 200, data: { data: null } }),
        0,
      ),
    );
    page.onShow();
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.profile).toBeNull();
    expect(page.data.error).toBe("服务端返回异常，请稍后重试");
    wx.request.mockImplementation(respond);
    await page.reload();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    expect(page.data.error).toBe("");
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it("rejects null GraphQL mutation data asynchronously without success toast", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    page.data.nicknameDraft = "新昵称";
    let mutations = 0;
    wx.request.mockImplementation((options: RequestOptions) => {
      if (options.data.query?.includes("updateTrpgNickname")) {
        mutations += 1;
        const attempt = mutations;
        setTimeout(() => {
          if (attempt === 1) {
            options.success({ statusCode: 200, data: { data: null } });
          } else {
            options.success({
              statusCode: 200,
              data: { data: { updateTrpgNickname: { success: true } } },
            });
          }
        }, 0);
        return;
      }
      respond(options);
    });
    page.saveNickname();
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.error).toBe("服务端返回异常，请稍后重试");
    expect(wx.showToast).not.toHaveBeenCalled();
    page.saveNickname();
    await vi.waitFor(() =>
      expect(wx.showToast).toHaveBeenCalledWith({
        title: "昵称已更新",
        icon: "success",
      }),
    );
    expect(page.data.error).toBe("");
    expect(page.data.busy).toBe(false);
    page.onUnload();
  });

  it("does not report a nickname update when the mutation returns success false", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    page.data.nicknameDraft = "新昵称";
    wx.request.mockImplementation((options: RequestOptions) => {
      if (options.data.query?.includes("updateTrpgNickname")) {
        options.success({
          statusCode: 200,
          data: { data: { updateTrpgNickname: { success: false } } },
        });
        return;
      }
      respond(options);
    });
    page.saveNickname();
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.error).toBe("昵称更新失败，请重试");
    expect(wx.showToast).not.toHaveBeenCalled();
    page.onUnload();
  });

  it("stays logged out after failed logout when storage deletion also fails", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({ statusCode: 500, data: { message: "退出失败" } }),
    );
    wx.removeStorageSync.mockImplementationOnce(() => {
      throw new Error("storage busy");
    });
    page.logout();
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.profile).toBeNull();
    expect(page.data.error).toBe("退出失败");
    expect(token()).toBe("");
    const callsAfterLogout = wx.request.mock.calls.length;
    page.onShow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(wx.request.mock.calls.length).toBe(callsAfterLogout);
    expect(page.data.loggedIn).toBe(false);
    page.onUnload();
  });

  it.each([
    ["204", { statusCode: 204, data: "" }, ""],
    ["500", { statusCode: 500, data: { message: "退出失败" } }, "退出失败"],
  ] as const)("clears the page and invalidates the token when logout %s arrives while cache reads fail", async (_name, response, expectedError) => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return "token";
    });
    let pendingLogout: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      pendingLogout = options;
    });
    page.logout();
    await vi.waitFor(() => expect(pendingLogout).toBeDefined());
    readable = false;
    pendingLogout?.success({
      statusCode: response.statusCode,
      data: response.data as unknown as RequestOptions["data"],
    });
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.profile).toBeNull();
    expect(page.data.records).toEqual([]);
    expect(page.data.error).toBe(expectedError);
    readable = true;
    expect(token()).toBe("");
    page.onShow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.data.loggedIn).toBe(false);
    page.onUnload();
    saveToken("token");
  });

  it.each([
    ["204", { statusCode: 204, data: "" }],
    ["500", { statusCode: 500, data: { message: "退出失败" } }],
  ] as const)("does not clear B when logout entry reads fail before a late %s response", async (_name, response) => {
    let stored = "token-A";
    let failNextRead = false;
    wx.setStorageSync.mockImplementation((key: string, value: string) => {
      if (key === "diceshock-miniapp-session") stored = String(value);
    });
    wx.getStorageSync.mockImplementation((key?: string) => {
      if (key !== "diceshock-miniapp-session") return "";
      if (failNextRead) {
        failNextRead = false;
        throw new Error("logout entry cache read failed");
      }
      return stored;
    });
    saveToken("token-A");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    let pendingLogout: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      pendingLogout = options;
    });
    wx.removeStorageSync.mockClear();
    failNextRead = true;
    page.logout();
    await vi.waitFor(() => expect(pendingLogout).toBeDefined());
    saveToken("token-B");
    pendingLogout?.success({
      statusCode: response.statusCode,
      data: response.data as unknown as RequestOptions["data"],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(token()).toBe("token-B");
    expect(wx.removeStorageSync).not.toHaveBeenCalled();
    page.onUnload();
    wx.setStorageSync.mockImplementation(() => {});
    saveToken("token");
  });

  it("completes logout 204 when the first response check passes and the next read fails", async () => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    let pendingLogout: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      pendingLogout = options;
    });
    page.logout();
    await vi.waitFor(() => expect(pendingLogout).toBeDefined());
    const original = wx.getStorageSync.getMockImplementation() as
      | ((key: string) => string)
      | undefined;
    let responseReads = 0;
    wx.getStorageSync.mockImplementation((key?: string) => {
      if (key === "diceshock-miniapp-session") {
        responseReads += 1;
        if (responseReads === 2) throw new Error("cache read failed");
      }
      return original ? original(key ?? "") : "";
    });
    pendingLogout?.success({
      statusCode: 204,
      data: "" as unknown as RequestOptions["data"],
    });
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.profile).toBeNull();
    expect(page.data.records).toEqual([]);
    expect(page.data.error).toBe("");
    expect(token()).toBe("");
    page.onUnload();
    saveToken("token");
  });

  it.each([
    ["204", { statusCode: 204, data: "" }, ""],
    ["500", { statusCode: 500, data: { message: "退出失败" } }, "退出失败"],
  ] as const)("clears logout %s state when both cache reading and deleting fail", async (_name, response, expectedError) => {
    saveToken("token");
    wx.getStorageSync.mockReturnValue("token");
    const page = await loadAccountPage();
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.profile).not.toBeNull());
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return "token";
    });
    wx.removeStorageSync.mockImplementation(() => {
      throw new Error("login cache delete failed");
    });
    let pendingLogout: RequestOptions | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      pendingLogout = options;
    });
    page.logout();
    await vi.waitFor(() => expect(pendingLogout).toBeDefined());
    readable = false;
    pendingLogout?.success({
      statusCode: response.statusCode,
      data: response.data as unknown as RequestOptions["data"],
    });
    await vi.waitFor(() => expect(page.data.busy).toBe(false));
    expect(page.data.loggedIn).toBe(false);
    expect(page.data.profile).toBeNull();
    expect(page.data.records).toEqual([]);
    expect(page.data.error).toBe(expectedError);
    readable = true;
    expect(token()).toBe("");
    page.onUnload();
    wx.removeStorageSync.mockImplementation(() => {});
    saveToken("token");
  });
});
