import { beforeEach, describe, expect, it, vi } from "vitest";
import { PRIVACY_REQUIRED_MESSAGE } from "../src/utils/phone-auth";

type RequestOptions = {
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
    data: Record<string, unknown> & { submitting: boolean; error: string };
    onLoad: () => void;
    onUnload: () => void;
    phoneLogin: (e: { detail: { code?: string; errMsg?: string } }) => void;
    agree: () => void;
    decline: () => void;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  wx.getStorageSync.mockReturnValue("");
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

  it("does not navigate or update after the page is unloaded", async () => {
    const page = await loadPage();
    page.onLoad();
    let resolveRequest:
      | ((result: { statusCode: number; data: object }) => void)
      | undefined;
    wx.request.mockImplementation((options: RequestOptions) => {
      resolveRequest = options.success;
    });
    page.phoneLogin({ detail: { code: "phone-code" } });
    page.onUnload();
    resolveRequest?.({ statusCode: 200, data: { accessToken: "token" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wx.navigateBack).not.toHaveBeenCalled();
  });
});
