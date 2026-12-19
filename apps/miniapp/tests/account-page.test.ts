import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveToken } from "../src/services/client";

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
    };
    onLoad: () => void;
    onShow: () => void;
    onUnload: () => void;
    reload: () => Promise<void>;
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
});
