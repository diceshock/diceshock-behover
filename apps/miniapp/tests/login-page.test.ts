import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearToken, saveToken } from "../src/services/client";
import { PRIVACY_REQUIRED_MESSAGE } from "../src/utils/phone-auth";

type RequestOptions = {
  data?: { phoneCode?: string };
  success: (result: { statusCode: number; data: object }) => void;
  fail: () => void;
};

const { wx, Page } = vi.hoisted(() => {
  const wx = {
    getStorageSync: vi.fn(() => ""),
    setStorageSync: vi.fn(),
    removeStorageSync: vi.fn(),
    request: vi.fn(),
    getPrivacySetting: vi.fn(),
    onNeedPrivacyAuthorization: vi.fn(),
    offNeedPrivacyAuthorization: vi.fn(),
    login: vi.fn(),
    requirePrivacyAuthorize: vi.fn(),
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

let optionsTemplate: Record<string, unknown> | undefined;

async function loadPage() {
  if (!optionsTemplate) {
    await import("../src/pages/login/index");
    optionsTemplate = Page.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  }
  const options = optionsTemplate as Record<string, unknown> & {
    data: Record<string, unknown>;
    run: (task: () => Promise<unknown>) => Promise<void>;
    [key: string]: unknown;
  };
  const page = {
    ...options,
    data: structuredClone(options.data),
    disposed: false,
    verifyCompleted: false,
    setData(patch: Record<string, unknown>) {
      Object.assign(this.data, patch);
    },
  };
  for (const [key, value] of Object.entries(options)) {
    if (typeof value === "function") {
      (page as Record<string, unknown>)[key] = value.bind(page);
    }
  }
  return page as unknown as {
    data: Record<string, unknown> & {
      submitting: boolean;
      error: string;
      navigationFailed: boolean;
    };
    onLoad: () => void;
    onUnload: () => void;
    phoneLogin: (e: { detail: { code?: string; errMsg?: string } }) => void;
    agree: () => void;
    decline: () => void;
    retryNavigation: () => void;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  wx.getStorageSync.mockReturnValue("");
  wx.setStorageSync.mockImplementation(() => {});
  wx.navigateBack.mockImplementation(() => {});
  wx.redirectTo.mockImplementation(() => {});
  wx.getPrivacySetting.mockImplementation(
    (options: { success: (setting: { needAuthorization: boolean }) => void }) =>
      options.success({ needAuthorization: false }),
  );
  wx.requirePrivacyAuthorize.mockImplementation(
    (options: { success: () => void }) => options.success(),
  );
  wx.login.mockImplementation(
    (options: { success: (result: { code: string }) => void }) =>
      options.success({ code: "wx-code" }),
  );
});

describe("miniapp phone login page", () => {
  it("ignores repeated callbacks while verification is pending and after success", async () => {
    const page = await loadPage();
    page.onLoad();
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    const callback = { detail: { code: "phone-code" } };
    page.phoneLogin(callback);
    page.phoneLogin(callback);
    await vi.waitFor(() => expect(wx.request).toHaveBeenCalledTimes(1));
    pending[0].success({ statusCode: 200, data: { accessToken: "token" } });
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    page.phoneLogin(callback);
    expect(wx.request).toHaveBeenCalledTimes(1);
    expect(page.data.submitting).toBe(true);
  });

  it("restores the button after failure and allows a retry", async () => {
    const page = await loadPage();
    page.onLoad();
    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({ statusCode: 401, data: {} }),
    );
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(page.data.submitting).toBe(false));
    expect(page.data.error).toContain("登录已过期");
    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({ statusCode: 200, data: { accessToken: "token" } }),
    );
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(wx.request).toHaveBeenCalledTimes(2);
  });

  it("distinguishes privacy denial and phone denial without sending a request", async () => {
    const page = await loadPage();
    page.onLoad();
    page.decline();
    page.phoneLogin({ detail: { code: "phone-code" } });
    expect(page.data.error).toBe(PRIVACY_REQUIRED_MESSAGE);
    expect(wx.request).not.toHaveBeenCalled();

    page.agree();
    page.phoneLogin({
      detail: { errMsg: "getPhoneNumber:fail user deny" },
    });
    expect(page.data.error).toContain("拒绝手机号授权");
    expect(wx.request).not.toHaveBeenCalled();
  });

  it("does not send verify if the page unloads while wx.login is pending", async () => {
    const page = await loadPage();
    page.onLoad();
    let resolveLogin: ((result: { code: string }) => void) | undefined;
    wx.login.mockImplementation(
      (options: { success: (result: { code: string }) => void }) => {
        resolveLogin = options.success;
      },
    );
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(wx.login).toHaveBeenCalled());
    page.onUnload();
    resolveLogin?.({ code: "late-code" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wx.request).not.toHaveBeenCalled();
    expect(wx.setStorageSync).not.toHaveBeenCalled();
    expect(wx.navigateBack).not.toHaveBeenCalled();
  });

  it("does not store or navigate when unloaded after verify was sent", async () => {
    const page = await loadPage();
    page.onLoad();
    let resolveRequest:
      | ((result: { statusCode: number; data: object }) => void)
      | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      resolveRequest = options.success;
    });
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(wx.request).toHaveBeenCalled());
    page.onUnload();
    resolveRequest?.({ statusCode: 200, data: { accessToken: "token" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wx.setStorageSync).not.toHaveBeenCalled();
    expect(wx.navigateBack).not.toHaveBeenCalled();
  });

  it("restores the button when saving the token fails", async () => {
    const page = await loadPage();
    page.onLoad();
    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({ statusCode: 200, data: { accessToken: "token" } }),
    );
    wx.setStorageSync.mockImplementationOnce(() => {
      throw new Error("storage full");
    });
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(page.data.submitting).toBe(false));
    expect(page.data.error).toContain("保存失败");
    expect(wx.navigateBack).not.toHaveBeenCalled();
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(wx.request).toHaveBeenCalledTimes(2);
  });

  it("offers navigation-only recovery when both navigation fallbacks fail", async () => {
    const page = await loadPage();
    page.onLoad();
    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({ statusCode: 200, data: { accessToken: "token" } }),
    );
    wx.navigateBack.mockImplementation((options: { fail?: () => void }) =>
      options.fail?.(),
    );
    wx.redirectTo.mockImplementation(
      (options: { fail?: () => void; success?: () => void }) =>
        options.fail?.(),
    );
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(page.data.navigationFailed).toBe(true));
    expect(page.data.submitting).toBe(false);
    expect(page.data.error).toContain("跳转失败");
    expect(wx.request).toHaveBeenCalledTimes(1);
    wx.redirectTo.mockImplementation((options: { success?: () => void }) =>
      options.success?.(),
    );
    page.retryNavigation();
    expect(wx.redirectTo).toHaveBeenCalledTimes(2);
    expect(wx.request).toHaveBeenCalledTimes(1);
  });

  it("shows the original verify failure message and restores the button", async () => {
    const page = await loadPage();
    page.onLoad();
    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({
        statusCode: 403,
        data: { message: "手机号验证失败：账号已停用" },
      }),
    );
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(page.data.submitting).toBe(false));
    expect(page.data.error).toBe("手机号验证失败：账号已停用");
    expect(wx.setStorageSync).not.toHaveBeenCalled();
    expect(wx.navigateBack).not.toHaveBeenCalled();
  });

  it("recovers from an asynchronous malformed verify failure and allows retry", async () => {
    const page = await loadPage();
    page.onLoad();
    let requests = 0;
    wx.request.mockImplementation((options: RequestOptions) => {
      requests += 1;
      const attempt = requests;
      setTimeout(() => {
        if (attempt === 1) {
          options.success({ statusCode: 500, data: { errors: [null] } });
        } else {
          options.success({ statusCode: 200, data: { accessToken: "token" } });
        }
      }, 0);
    });
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(page.data.submitting).toBe(false));
    expect(page.data.error).toBe("请求失败，请稍后重试");
    expect(wx.setStorageSync).not.toHaveBeenCalled();
    expect(wx.navigateBack).not.toHaveBeenCalled();
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(requests).toBe(2);
  });

  it("rejects invalid accessToken values asynchronously and allows retry", async () => {
    const page = await loadPage();
    page.onLoad();
    const payloads = [
      { accessToken: null },
      { accessToken: 123 },
      { accessToken: "   " },
      {},
    ];
    let requests = 0;
    wx.request.mockImplementation((options: RequestOptions) => {
      const payload = payloads[requests] ?? { accessToken: "valid-token" };
      requests += 1;
      setTimeout(() => options.success({ statusCode: 200, data: payload }), 0);
    });
    for (let index = 0; index < payloads.length; index++) {
      page.phoneLogin({ detail: { code: "phone-code" } });
      await vi.waitFor(() => expect(page.data.submitting).toBe(false));
      expect(page.data.error).toBe("登录失败，请重试");
      expect(wx.setStorageSync).not.toHaveBeenCalled();
      expect(wx.navigateBack).not.toHaveBeenCalled();
    }
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    expect(requests).toBe(payloads.length + 1);
    expect(wx.setStorageSync).toHaveBeenCalledTimes(1);
  });

  it("does not redirect after unload when navigateBack fails late", async () => {
    const page = await loadPage();
    page.onLoad();
    wx.request.mockImplementation((options: RequestOptions) =>
      options.success({ statusCode: 200, data: { accessToken: "token" } }),
    );
    let failBack: (() => void) | undefined;
    wx.navigateBack.mockImplementation((options: { fail?: () => void }) => {
      failBack = options.fail;
    });
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(wx.navigateBack).toHaveBeenCalled());
    page.onUnload();
    failBack?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wx.redirectTo).not.toHaveBeenCalled();
  });

  it("lets only the latest of two concurrent verifies save and ignores the late response", async () => {
    const earlier = await loadPage();
    const later = await loadPage();
    earlier.onLoad();
    later.onLoad();
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    earlier.phoneLogin({ detail: { code: "phone-earlier" } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    later.phoneLogin({ detail: { code: "phone-later" } });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const earlierRequest = pending.find(
      (request) => request.data?.phoneCode === "phone-earlier",
    );
    const laterRequest = pending.find(
      (request) => request.data?.phoneCode === "phone-later",
    );
    laterRequest?.success({
      statusCode: 200,
      data: { accessToken: "token-later" },
    });
    await vi.waitFor(() =>
      expect(wx.setStorageSync).toHaveBeenCalledWith(
        "diceshock-miniapp-session",
        "token-later",
      ),
    );
    expect(wx.navigateBack).toHaveBeenCalledTimes(1);
    earlierRequest?.success({
      statusCode: 200,
      data: { accessToken: "token-earlier" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.setStorageSync).toHaveBeenCalledTimes(1);
    expect(
      wx.setStorageSync.mock.calls.some((call) => call[1] === "token-earlier"),
    ).toBe(false);
    expect(wx.navigateBack).toHaveBeenCalledTimes(1);
    earlier.onUnload();
    later.onUnload();
  });

  it("does not save a pending verify after the session has been cleared", async () => {
    const page = await loadPage();
    page.onLoad();
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    clearToken();
    pending[0].success({
      statusCode: 200,
      data: { accessToken: "token-after-logout" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.setStorageSync).not.toHaveBeenCalled();
    expect(wx.navigateBack).not.toHaveBeenCalled();
    page.onUnload();
  });

  it("allows the latest login to retry after failure and still rejects an older success", async () => {
    const earlier = await loadPage();
    const later = await loadPage();
    earlier.onLoad();
    later.onLoad();
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    earlier.phoneLogin({ detail: { code: "phone-earlier" } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    later.phoneLogin({ detail: { code: "phone-later" } });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const earlierRequest = pending.find(
      (request) => request.data?.phoneCode === "phone-earlier",
    );
    const laterRequest = pending.find(
      (request) => request.data?.phoneCode === "phone-later",
    );
    laterRequest?.success({
      statusCode: 403,
      data: { message: "验证失败" },
    });
    await vi.waitFor(() => expect(later.data.error).toContain("验证失败"));
    await vi.waitFor(() => expect(later.data.submitting).toBe(false));
    later.phoneLogin({ detail: { code: "phone-later-retry" } });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    const retry = pending.find(
      (request) => request.data?.phoneCode === "phone-later-retry",
    );
    earlierRequest?.success({
      statusCode: 200,
      data: { accessToken: "token-earlier" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.setStorageSync).not.toHaveBeenCalled();
    retry?.success({
      statusCode: 200,
      data: { accessToken: "token-retry" },
    });
    await vi.waitFor(() =>
      expect(wx.setStorageSync).toHaveBeenCalledWith(
        "diceshock-miniapp-session",
        "token-retry",
      ),
    );
    expect(wx.setStorageSync).toHaveBeenCalledTimes(1);
    earlier.onUnload();
    later.onUnload();
  });

  it("allocates the login attempt before privacy and cancels an older privacy wait", async () => {
    const earlier = await loadPage();
    const later = await loadPage();
    earlier.onLoad();
    later.onLoad();
    const privacy: { success: () => void }[] = [];
    wx.requirePrivacyAuthorize.mockImplementation(
      (options: { success: () => void }) => privacy.push(options),
    );
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    earlier.phoneLogin({ detail: { code: "phone-earlier" } });
    later.phoneLogin({ detail: { code: "phone-later" } });
    await vi.waitFor(() => expect(privacy).toHaveLength(2));
    privacy[1].success();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0].success({
      statusCode: 200,
      data: { accessToken: "token-later" },
    });
    await vi.waitFor(() =>
      expect(wx.setStorageSync).toHaveBeenCalledWith(
        "diceshock-miniapp-session",
        "token-later",
      ),
    );
    const loginCallsBeforeEarlierPrivacy = wx.login.mock.calls.length;
    privacy[0].success();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.login).toHaveBeenCalledTimes(loginCallsBeforeEarlierPrivacy);
    expect(pending).toHaveLength(1);
    expect(wx.setStorageSync).toHaveBeenCalledTimes(1);
    expect(wx.navigateBack).toHaveBeenCalledTimes(1);
    earlier.onUnload();
    later.onUnload();
  });

  it("does not send verify for an older wx.login callback after a newer login succeeds", async () => {
    const earlier = await loadPage();
    const later = await loadPage();
    earlier.onLoad();
    later.onLoad();
    const login: { success: (result: { code: string }) => void }[] = [];
    wx.login.mockImplementation(
      (options: { success: (result: { code: string }) => void }) =>
        login.push(options),
    );
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    earlier.phoneLogin({ detail: { code: "phone-earlier" } });
    await vi.waitFor(() => expect(login).toHaveLength(1));
    later.phoneLogin({ detail: { code: "phone-later" } });
    await vi.waitFor(() => expect(login).toHaveLength(2));
    login[1].success({ code: "wx-later" });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0].success({
      statusCode: 200,
      data: { accessToken: "token-later" },
    });
    await vi.waitFor(() =>
      expect(wx.setStorageSync).toHaveBeenCalledWith(
        "diceshock-miniapp-session",
        "token-later",
      ),
    );
    login[0].success({ code: "wx-earlier" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pending).toHaveLength(1);
    expect(wx.setStorageSync).toHaveBeenCalledTimes(1);
    expect(wx.navigateBack).toHaveBeenCalledTimes(1);
    earlier.onUnload();
    later.onUnload();
  });

  it("cancels a pending wx.login flow when the session is cleared", async () => {
    const page = await loadPage();
    page.onLoad();
    const login: { success: (result: { code: string }) => void }[] = [];
    wx.login.mockImplementation(
      (options: { success: (result: { code: string }) => void }) =>
        login.push(options),
    );
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(login).toHaveLength(1));
    clearToken();
    login[0].success({ code: "wx-late" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.request).not.toHaveBeenCalled();
    expect(wx.setStorageSync).not.toHaveBeenCalled();
    expect(wx.navigateBack).not.toHaveBeenCalled();
    expect(page.data.submitting).toBe(false);
    page.onUnload();
  });

  it("cancels a pending wx.login flow when another session is saved", async () => {
    const page = await loadPage();
    page.onLoad();
    const login: { success: (result: { code: string }) => void }[] = [];
    wx.login.mockImplementation(
      (options: { success: (result: { code: string }) => void }) =>
        login.push(options),
    );
    page.phoneLogin({ detail: { code: "phone-code" } });
    await vi.waitFor(() => expect(login).toHaveLength(1));
    saveToken("token-external");
    wx.setStorageSync.mockClear();
    login[0].success({ code: "wx-late" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wx.request).not.toHaveBeenCalled();
    expect(wx.setStorageSync).not.toHaveBeenCalled();
    expect(wx.navigateBack).not.toHaveBeenCalled();
    page.onUnload();
  });

  it("allows retry after the latest login fails while an older wx.login is still waiting", async () => {
    const earlier = await loadPage();
    const later = await loadPage();
    earlier.onLoad();
    later.onLoad();
    const login: { success: (result: { code: string }) => void }[] = [];
    wx.login.mockImplementation(
      (options: { success: (result: { code: string }) => void }) =>
        login.push(options),
    );
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    earlier.phoneLogin({ detail: { code: "phone-earlier" } });
    await vi.waitFor(() => expect(login).toHaveLength(1));
    later.phoneLogin({ detail: { code: "phone-later" } });
    await vi.waitFor(() => expect(login).toHaveLength(2));
    login[1].success({ code: "wx-later" });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0].success({ statusCode: 500, data: { message: "验证失败" } });
    await vi.waitFor(() => expect(later.data.error).toContain("验证失败"));
    await vi.waitFor(() => expect(later.data.submitting).toBe(false));
    wx.login.mockImplementation(
      (options: { success: (result: { code: string }) => void }) =>
        options.success({ code: "wx-retry" }),
    );
    later.phoneLogin({ detail: { code: "phone-retry" } });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    login[0].success({ code: "wx-earlier" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pending).toHaveLength(2);
    const retry = pending.find(
      (request) => request.data?.phoneCode === "phone-retry",
    );
    retry?.success({
      statusCode: 200,
      data: { accessToken: "token-retry" },
    });
    await vi.waitFor(() =>
      expect(wx.setStorageSync).toHaveBeenCalledWith(
        "diceshock-miniapp-session",
        "token-retry",
      ),
    );
    expect(wx.setStorageSync).toHaveBeenCalledTimes(1);
    expect(wx.navigateBack).toHaveBeenCalledTimes(1);
    earlier.onUnload();
    later.onUnload();
  });

  it("ignores an older verify failure after a newer login succeeds", async () => {
    const earlier = await loadPage();
    const later = await loadPage();
    earlier.onLoad();
    later.onLoad();
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    earlier.phoneLogin({ detail: { code: "phone-earlier" } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    later.phoneLogin({ detail: { code: "phone-later" } });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1].success({
      statusCode: 200,
      data: { accessToken: "token-later" },
    });
    await vi.waitFor(() =>
      expect(wx.setStorageSync).toHaveBeenCalledWith(
        "diceshock-miniapp-session",
        "token-later",
      ),
    );
    pending[0].success({
      statusCode: 500,
      data: { message: "旧验证失败" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(later.data.error).toBe("");
    expect(earlier.data.error).toBe("");
    expect(wx.setStorageSync).toHaveBeenCalledTimes(1);
    expect(wx.navigateBack).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(earlier.data.submitting).toBe(false));
    earlier.onUnload();
    later.onUnload();
  });

  it("does not let a late phoneLogin event from an unloaded page supersede the active login", async () => {
    const earlier = await loadPage();
    const later = await loadPage();
    earlier.onLoad();
    later.onLoad();
    const login: { success: (result: { code: string }) => void }[] = [];
    wx.login.mockImplementation(
      (options: { success: (result: { code: string }) => void }) =>
        login.push(options),
    );
    const pending: RequestOptions[] = [];
    wx.request.mockImplementation((options: RequestOptions) =>
      pending.push(options),
    );
    later.phoneLogin({ detail: { code: "phone-later" } });
    await vi.waitFor(() => expect(login).toHaveLength(1));
    earlier.onUnload();
    earlier.phoneLogin({ detail: { code: "phone-earlier" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(login).toHaveLength(1);
    expect(pending).toHaveLength(0);
    login[0].success({ code: "wx-later" });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0].success({
      statusCode: 200,
      data: { accessToken: "token-later" },
    });
    await vi.waitFor(() =>
      expect(wx.setStorageSync).toHaveBeenCalledWith(
        "diceshock-miniapp-session",
        "token-later",
      ),
    );
    expect(wx.navigateBack).toHaveBeenCalledTimes(1);
    later.onUnload();
  });

  it("does nothing when an unloaded page receives repeated phoneLogin events", async () => {
    const page = await loadPage();
    page.onLoad();
    page.onUnload();
    const dataBefore = JSON.stringify(page.data);
    wx.requirePrivacyAuthorize.mockClear();
    wx.login.mockClear();
    wx.request.mockClear();
    wx.navigateBack.mockClear();
    wx.redirectTo.mockClear();
    page.phoneLogin({ detail: { code: "phone-one" } });
    page.phoneLogin({ detail: { code: "phone-two" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(wx.requirePrivacyAuthorize).not.toHaveBeenCalled();
    expect(wx.login).not.toHaveBeenCalled();
    expect(wx.request).not.toHaveBeenCalled();
    expect(wx.navigateBack).not.toHaveBeenCalled();
    expect(wx.redirectTo).not.toHaveBeenCalled();
    expect(JSON.stringify(page.data)).toBe(dataBefore);
  });
});
