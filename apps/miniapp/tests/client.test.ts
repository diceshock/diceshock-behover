import { readFileSync } from "node:fs";
import { buildSchema, parse, validate } from "graphql";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as documents from "../src/graphql/__generated__/operations";
import {
  auth,
  expireSession,
  graphql,
  graphqlWithSession,
  onSessionExpired,
  qrConfirm,
  saveToken,
  token,
  uploadAvatar,
} from "../src/services/client";
import { definePage } from "../src/utils/page";

// Runtime globals of the WeChat JS engine and build-time `define`s; config.ts
// reads the defines at module evaluation, so they must exist before imports.
const { wx, Page } = vi.hoisted(() => {
  const globals = {
    wx: {
      getStorageSync: vi.fn(() => "token"),
      removeStorageSync: vi.fn(),
      setStorageSync: vi.fn(),
      request: vi.fn(),
      uploadFile: vi.fn(),
    },
    Page: vi.fn(),
  };
  Object.assign(globalThis, globals, {
    __API_ORIGIN__: "https://example.test",
    __STORE_MEDIA__: {},
    __SESSION_STORAGE_KEY__: "diceshock-miniapp-session",
  });
  return globals;
});

afterEach(() => vi.clearAllMocks());

describe("miniapp client", () => {
  it("uses only valid GraphQL operations", () => {
    const sdl = readFileSync(
      new URL("../../diceshock/schema.graphql", import.meta.url),
      "utf8",
    );
    // The runtime extends the drizzle schema with this SDL. Stub only the
    // drizzle root types; every domain type the miniapp queries is in the SDL.
    const schema = buildSchema(
      `type Query { _unused: Boolean } type Mutation { _unused: Boolean }${sdl}`,
    );
    const operations = Object.entries(documents).filter(([name]) =>
      /[a-z]Document$/.test(name),
    );
    expect(operations.length).toBeGreaterThan(0);
    for (const [, document] of operations)
      expect(validate(schema, parse(String(document)))).toEqual([]);
  });

  it("clears expired credentials and surfaces errors", async () => {
    wx.request.mockImplementation((options) =>
      options.success({ statusCode: 401, data: {} }),
    );
    await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
      "登录已过期",
    );
    expect(wx.removeStorageSync).toHaveBeenCalled();
  });

  it.each([
    403, 409, 410, 500,
  ])("rejects HTTP %i with the server message and keeps the valid session", async (status) => {
    wx.request.mockImplementation((options) =>
      options.success({
        statusCode: status,
        data: { message: `服务端错误-${status}` },
      }),
    );
    await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
      `服务端错误-${status}`,
    );
    expect(wx.removeStorageSync).not.toHaveBeenCalled();
  });

  it("rejects an asynchronous malformed 403 without clearing the session", async () => {
    wx.request.mockImplementation((options) =>
      setTimeout(
        () =>
          options.success({
            statusCode: 403,
            data: { message: "服务端提示", errors: { field: "err" } },
          }),
        0,
      ),
    );
    await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
      "服务端提示",
    );
    expect(wx.removeStorageSync).not.toHaveBeenCalled();
  });

  it("prefers a top-level message on non-2xx over GraphQL errors asynchronously", async () => {
    wx.request.mockImplementation((options) =>
      setTimeout(
        () =>
          options.success({
            statusCode: 403,
            data: {
              message: "服务端提示",
              errors: [{ message: "另一条提示" }],
            },
          }),
        0,
      ),
    );
    await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
      "服务端提示",
    );
  });

  it("rejects an asynchronous 500 body containing [null] errors", async () => {
    wx.request.mockImplementation((options) =>
      setTimeout(
        () => options.success({ statusCode: 500, data: { errors: [null] } }),
        0,
      ),
    );
    await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
      "请求失败，请稍后重试",
    );
  });

  it("rejects invalid 200 GraphQL response shapes", async () => {
    for (const data of [
      { errors: { field: "err" } },
      { errors: [null] },
      { data: "not-an-object" },
      { data: null },
      { data: {} },
      {},
    ]) {
      wx.request.mockImplementation((options) =>
        setTimeout(() => options.success({ statusCode: 200, data }), 0),
      );
      await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
        "服务端返回异常，请稍后重试",
      );
    }
  });

  it("rejects a non-JSON 502 with a generic error", async () => {
    wx.request.mockImplementation((options) =>
      options.success({ statusCode: 502, data: "Bad Gateway" }),
    );
    await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
      "请求失败，请稍后重试",
    );
    expect(wx.removeStorageSync).not.toHaveBeenCalled();
  });

  it("accepts a 200 QR confirmation only when ok is true", async () => {
    wx.request.mockImplementation((options) =>
      options.success({ statusCode: 200, data: { ok: true } }),
    );
    await expect(qrConfirm("qr-1")).resolves.toMatchObject({ ok: true });
    wx.request.mockImplementation((options) =>
      options.success({ statusCode: 200, data: { ok: false } }),
    );
    await expect(qrConfirm("qr-1")).rejects.toThrow("扫码确认失败");
  });

  it("rejects a 403 QR confirmation with the server message", async () => {
    wx.request.mockImplementation((options) =>
      options.success({ statusCode: 403, data: { message: "二维码已过期" } }),
    );
    await expect(qrConfirm("qr-1")).rejects.toThrow("二维码已过期");
  });

  it("does not clear a newer token when an old request returns 401", async () => {
    wx.getStorageSync.mockReturnValue("old-token");
    wx.request.mockImplementation((options) => {
      wx.getStorageSync.mockReturnValue("new-token");
      options.success({ statusCode: 401, data: {} });
    });
    await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
      "登录已过期",
    );
    expect(wx.removeStorageSync).not.toHaveBeenCalled();
    wx.getStorageSync.mockReturnValue("token");
  });

  it("does not clear a newer token when an old request returns GraphQL UNAUTHORIZED", async () => {
    wx.getStorageSync.mockReturnValue("old-token");
    wx.request.mockImplementation((options) => {
      wx.getStorageSync.mockReturnValue("new-token");
      options.success({
        statusCode: 200,
        data: {
          errors: [{ message: "未登录", extensions: { code: "UNAUTHORIZED" } }],
        },
      });
    });
    await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
      "登录已过期",
    );
    expect(wx.removeStorageSync).not.toHaveBeenCalled();
    wx.getStorageSync.mockReturnValue("token");
  });

  it("rejects GraphQL errors even when HTTP returns 200", async () => {
    wx.request.mockImplementation((options) =>
      options.success({ statusCode: 200, data: { errors: ["席位已满"] } }),
    );
    await expect(graphql(documents.JoinDocument, { id: "s1" })).rejects.toThrow(
      "席位已满",
    );
  });

  it("does not write busy or error state after page unload", async () => {
    definePage({ data: {} });
    const options = Page.mock.calls[0][0];
    const page = { data: { busy: false }, disposed: false, setData: vi.fn() };
    let reject: (reason: Error) => void = () => {};
    const task = new Promise((_resolve, fail) => {
      reject = fail;
    });
    const work = options.run.call(page, () => task);
    options.onUnload.call(page);
    reject(new Error("offline"));
    await work;
    expect(page.setData).toHaveBeenCalledTimes(1);
  });

  it("notifies expiry listeners and blocks reuse when storage deletion fails", async () => {
    let stored = "token";
    wx.getStorageSync.mockImplementation(() => stored);
    wx.setStorageSync.mockImplementation((_key, value) => {
      stored = value as string;
    });
    wx.removeStorageSync.mockImplementationOnce(() => {
      throw new Error("storage busy");
    });
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      wx.request.mockImplementation((options) =>
        options.success({ statusCode: 401, data: {} }),
      );
      await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
        "登录已过期",
      );
      expect(listener).toHaveBeenCalledTimes(1);
      expect(token()).toBe("");
      expect(token()).toBe("");
      saveToken("new-token");
      expect(token()).toBe("new-token");
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
      wx.setStorageSync.mockImplementation(() => {});
    }
  });

  it("does not resolve an old authenticated success after the session changed", async () => {
    let stored = "old-token";
    wx.getStorageSync.mockImplementation(() => stored);
    const pending: {
      success: (result: { statusCode: number; data: unknown }) => void;
    }[] = [];
    wx.request.mockImplementation((options) => {
      pending.push(options);
    });
    try {
      const result = graphql(documents.ProfileDocument);
      stored = "new-token";
      pending[0].success({
        statusCode: 200,
        data: { data: { trpgProfile: { id: "new-user" } } },
      });
      await expect(result).rejects.toThrow("登录已过期，请重新登录");
    } finally {
      wx.getStorageSync.mockReturnValue("token");
    }
  });

  it("invalidates a session expiring while its authenticated request is in flight", async () => {
    let stored = "token";
    wx.getStorageSync.mockImplementation(() => stored);
    wx.removeStorageSync.mockImplementation(() => {
      stored = "";
    });
    const pending: {
      success: (result: { statusCode: number; data: unknown }) => void;
    }[] = [];
    wx.request.mockImplementation((options) => {
      pending.push(options);
    });
    try {
      const result = graphql(documents.ProfileDocument);
      expireSession();
      pending[0].success({
        statusCode: 200,
        data: { data: { trpgProfile: { id: "old-user" } } },
      });
      await expect(result).rejects.toThrow("登录已过期，请重新登录");
    } finally {
      wx.getStorageSync.mockReturnValue("token");
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("accepts phone verification after an older session is invalidated mid-flight", async () => {
    let stored = "old-token";
    wx.getStorageSync.mockImplementation(() => stored);
    wx.removeStorageSync.mockImplementation(() => {
      stored = "";
    });
    const pending: {
      success: (result: { statusCode: number; data: unknown }) => void;
    }[] = [];
    wx.request.mockImplementation((options) => {
      pending.push(options);
    });
    try {
      const verify = auth("verify", {
        code: "wx-code",
        phoneCode: "phone-code",
      });
      expireSession();
      pending[0]?.success({
        statusCode: 200,
        data: { accessToken: "new-token" },
      });
      await expect(verify).resolves.toEqual({ accessToken: "new-token" });
    } finally {
      saveToken("token");
      wx.getStorageSync.mockReturnValue("token");
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  type PendingAuthRequest = {
    data: { query?: string; code?: string; phoneCode?: string };
    success: (result: { statusCode: number; data: unknown }) => void;
  };

  it("accepts a verify success after an older business request receives 401", async () => {
    let stored = "old-token";
    wx.getStorageSync.mockImplementation(() => stored);
    wx.removeStorageSync.mockImplementation(() => {
      stored = "";
    });
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => {
      pending.push(options);
    });
    try {
      const profile = graphql(documents.ProfileDocument);
      const verify = auth("verify", {
        code: "wx-code",
        phoneCode: "phone-code",
      });
      const profileRequest = pending.find((request) => request.data.query);
      const verifyRequest = pending.find(
        (request) => request.data.phoneCode === "phone-code",
      );
      profileRequest?.success({ statusCode: 401, data: {} });
      await expect(profile).rejects.toThrow("登录已过期");
      verifyRequest?.success({
        statusCode: 200,
        data: { accessToken: "new-token" },
      });
      await expect(verify).resolves.toEqual({ accessToken: "new-token" });
    } finally {
      saveToken("token");
      wx.getStorageSync.mockReturnValue("token");
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("keeps a new login session when an old business request returns 401 afterwards", async () => {
    let stored = "old-token";
    wx.getStorageSync.mockImplementation(() => stored);
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => {
      pending.push(options);
    });
    try {
      const profile = graphql(documents.ProfileDocument);
      const verify = auth("verify", {
        code: "wx-code",
        phoneCode: "phone-code",
      });
      const profileRequest = pending.find((request) => request.data.query);
      const verifyRequest = pending.find(
        (request) => request.data.phoneCode === "phone-code",
      );
      verifyRequest?.success({
        statusCode: 200,
        data: { accessToken: "new-token" },
      });
      await expect(verify).resolves.toEqual({ accessToken: "new-token" });
      saveToken("new-token");
      stored = "new-token";
      wx.removeStorageSync.mockClear();
      profileRequest?.success({ statusCode: 401, data: {} });
      await expect(profile).rejects.toThrow("登录已过期");
      expect(token()).toBe("new-token");
      expect(wx.removeStorageSync).not.toHaveBeenCalled();
    } finally {
      saveToken("token");
      wx.getStorageSync.mockReturnValue("token");
    }
  });

  it("does not expire pages for anonymous 401 or GraphQL UNAUTHORIZED responses", async () => {
    wx.getStorageSync.mockReturnValue("");
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      wx.request.mockImplementation((options) =>
        options.success({ statusCode: 401, data: {} }),
      );
      await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
        "登录已过期，请重新登录",
      );
      wx.request.mockImplementation((options) =>
        options.success({
          statusCode: 200,
          data: {
            errors: [
              { message: "未登录", extensions: { code: "UNAUTHORIZED" } },
            ],
          },
        }),
      );
      await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
        "登录已过期，请重新登录",
      );
      wx.uploadFile.mockImplementationOnce((options) =>
        options.success({ statusCode: 401, data: "{}" }),
      );
      await expect(uploadAvatar("/tmp/avatar.png")).rejects.toThrow(
        "登录已过期，请重新登录",
      );
      expect(listener).not.toHaveBeenCalled();
      expect(wx.removeStorageSync).not.toHaveBeenCalled();
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
    }
  });

  it("does not expire an existing session when verify itself returns 401", async () => {
    let stored = "old-token";
    wx.getStorageSync.mockImplementation(() => stored);
    wx.removeStorageSync.mockImplementation(() => {
      stored = "";
    });
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      wx.request.mockImplementation((options) =>
        options.success({ statusCode: 401, data: {} }),
      );
      await expect(
        auth("verify", { code: "wx-code", phoneCode: "phone-code" }),
      ).rejects.toThrow("登录已过期");
      expect(listener).not.toHaveBeenCalled();
      expect(token()).toBe("old-token");
      expect(wx.removeStorageSync).not.toHaveBeenCalled();
    } finally {
      off();
      saveToken("token");
      wx.getStorageSync.mockReturnValue("token");
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("rejects a protected request without sending when login cache cannot be read", async () => {
    let readable = false;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return "old-token";
    });
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      expect(() => token()).not.toThrow();
      expect(token()).toBe("");
      await expect(graphql(documents.ProfileDocument)).rejects.toThrow(
        "登录状态暂时无法读取",
      );
      expect(wx.request).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
      readable = true;
      expect(token()).toBe("old-token");
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
    }
  });

  it("rejects a response when login cache becomes unreadable during an authenticated request", async () => {
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return "token";
    });
    const pending: {
      success: (result: { statusCode: number; data: unknown }) => void;
    }[] = [];
    wx.request.mockImplementation((options) => pending.push(options));
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      const result = graphql(documents.ProfileDocument);
      readable = false;
      pending[0].success({
        statusCode: 200,
        data: { data: { trpgProfile: { id: "old-user" } } },
      });
      await expect(result).rejects.toThrow("登录状态暂时无法读取");
      expect(listener).not.toHaveBeenCalled();
      expect(wx.removeStorageSync).not.toHaveBeenCalled();
      readable = true;
      expect(token()).toBe("token");
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
    }
  });

  it("broadcasts expiry and blocks old-session restoration when reading and deleting storage both fail", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.removeStorageSync.mockImplementation(() => {
      throw new Error("login cache delete failed");
    });
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      readable = false;
      expect(() => expireSession()).not.toThrow();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(() => token()).not.toThrow();
      expect(token()).toBe("");
      readable = true;
      expect(token()).toBe("");
      expect(stored).toBe("old-token");
      saveToken("new-token");
      stored = "new-token";
      expect(token()).toBe("new-token");
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("invalidates an authenticated request on HTTP 401 even when login cache becomes unreadable", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.removeStorageSync.mockImplementation(() => {});
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => pending.push(options));
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      const result = graphql(documents.ProfileDocument);
      readable = false;
      pending[0].success({ statusCode: 401, data: {} });
      await expect(result).rejects.toThrow("登录已过期");
      expect(listener).toHaveBeenCalledTimes(1);
      readable = true;
      expect(token()).toBe("");
      expect(stored).toBe("old-token");
      saveToken("new-token");
      stored = "new-token";
      expect(token()).toBe("new-token");
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
      wx.setStorageSync.mockImplementation(() => {});
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("invalidates an authenticated request on GraphQL UNAUTHORIZED while login cache is unreadable", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.removeStorageSync.mockImplementation(() => {});
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => pending.push(options));
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      const result = graphql(documents.ProfileDocument);
      readable = false;
      pending[0].success({
        statusCode: 200,
        data: {
          errors: [{ message: "未登录", extensions: { code: "UNAUTHORIZED" } }],
        },
      });
      await expect(result).rejects.toThrow("登录已过期");
      expect(listener).toHaveBeenCalledTimes(1);
      readable = true;
      expect(token()).toBe("");
      expect(stored).toBe("old-token");
      saveToken("token");
      stored = "token";
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("invalidates an upload on 401 while login cache is unreadable", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.removeStorageSync.mockImplementation(() => {});
    const uploads: {
      success: (result: { statusCode: number; data: string }) => void;
    }[] = [];
    wx.uploadFile.mockImplementation((options) => uploads.push(options));
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      const result = uploadAvatar("/tmp/avatar.png");
      readable = false;
      uploads[0].success({ statusCode: 401, data: "{}" });
      await expect(result).rejects.toThrow("登录已过期");
      expect(listener).toHaveBeenCalledTimes(1);
      readable = true;
      expect(token()).toBe("");
      expect(stored).toBe("old-token");
      saveToken("token");
      stored = "token";
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
      wx.removeStorageSync.mockImplementation(() => {});
      wx.uploadFile.mockImplementation(() => {});
    }
  });

  it("does not let an old unreadable-cache 401 clear a newer login session", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.setStorageSync.mockImplementation((_key, value) => {
      stored = String(value);
    });
    wx.removeStorageSync.mockImplementation(() => {});
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => pending.push(options));
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      const result = graphql(documents.ProfileDocument);
      saveToken("token-B");
      readable = false;
      pending[0].success({ statusCode: 401, data: {} });
      await expect(result).rejects.toThrow("登录已过期");
      expect(listener).not.toHaveBeenCalled();
      readable = true;
      expect(token()).toBe("token-B");
      expect(stored).toBe("token-B");
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
      wx.setStorageSync.mockImplementation(() => {});
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("still allows a pending new verify to succeed after an unreadable-cache 401", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.setStorageSync.mockImplementation((_key, value) => {
      stored = String(value);
    });
    wx.removeStorageSync.mockImplementation(() => {});
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => pending.push(options));
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      const profile = graphql(documents.ProfileDocument);
      const verify = auth("verify", {
        code: "wx-code",
        phoneCode: "phone-code",
      });
      readable = false;
      pending
        .find((request) => request.data?.query)
        ?.success({ statusCode: 401, data: {} });
      await expect(profile).rejects.toThrow("登录已过期");
      expect(listener).toHaveBeenCalledTimes(1);
      pending
        .find((request) => request.data?.phoneCode === "phone-code")
        ?.success({
          statusCode: 200,
          data: { accessToken: "fresh-token" },
        });
      await expect(verify).resolves.toEqual({ accessToken: "fresh-token" });
      readable = true;
      saveToken("fresh-token");
      expect(token()).toBe("fresh-token");
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
      wx.setStorageSync.mockImplementation(() => {});
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("invalidates on 401 when both login cache reading and deleting fail", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.removeStorageSync.mockImplementation(() => {
      throw new Error("login cache delete failed");
    });
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => pending.push(options));
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    try {
      const result = graphql(documents.ProfileDocument);
      readable = false;
      pending[0].success({ statusCode: 401, data: {} });
      await expect(result).rejects.toThrow("登录已过期");
      expect(listener).toHaveBeenCalledTimes(1);
      readable = true;
      expect(token()).toBe("");
      expect(stored).toBe("old-token");
      saveToken("new-token");
      stored = "new-token";
      expect(token()).toBe("new-token");
    } finally {
      off();
      wx.getStorageSync.mockReturnValue("token");
      wx.setStorageSync.mockImplementation(() => {});
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("returns a session-bound GraphQL result with an unavailable proof when its success read fails", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.setStorageSync.mockImplementation((_key, value) => {
      stored = String(value);
    });
    wx.removeStorageSync.mockImplementation(() => {});
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => pending.push(options));
    try {
      const result = graphqlWithSession(documents.StoresDocument);
      readable = false;
      pending[0].success({
        statusCode: 200,
        data: { data: { trpgStores: [] } },
      });
      const resolved = await result;
      expect(resolved.data).toEqual({ trpgStores: [] });
      expect(resolved.session).toMatchObject({
        token: "old-token",
        status: "unavailable",
      });
      expect(typeof resolved.session.version).toBe("number");
      expect(token()).toBe("");
      readable = true;
      saveToken("token");
      expect(token()).toBe("token");
    } finally {
      wx.getStorageSync.mockReturnValue("token");
      wx.setStorageSync.mockImplementation(() => {});
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });

  it("rejects a session-bound GraphQL result after a newer login changes the session", async () => {
    let stored = "old-token";
    let readable = true;
    wx.getStorageSync.mockImplementation(() => {
      if (!readable) throw new Error("login cache read failed");
      return stored;
    });
    wx.setStorageSync.mockImplementation((_key, value) => {
      stored = String(value);
    });
    wx.removeStorageSync.mockImplementation(() => {});
    const pending: PendingAuthRequest[] = [];
    wx.request.mockImplementation((options) => pending.push(options));
    try {
      const result = graphqlWithSession(documents.StoresDocument);
      saveToken("token-B");
      readable = false;
      pending[0].success({
        statusCode: 200,
        data: { data: { trpgStores: [] } },
      });
      await expect(result).rejects.toThrow("登录已过期");
      readable = true;
      expect(token()).toBe("token-B");
    } finally {
      wx.getStorageSync.mockReturnValue("token");
      wx.setStorageSync.mockImplementation(() => {});
      wx.removeStorageSync.mockImplementation(() => {});
    }
  });
});
