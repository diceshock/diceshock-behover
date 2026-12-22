import { describe, expect, it } from "vitest";
import { resolveMiniappConfig } from "../scripts/config";

const appId = "wx2dea4e74c1ecc1c5";
const acceptanceOrigin =
  "https://diceshock-behover-acceptance.hndppt.workers.dev";

describe("miniapp build target config", () => {
  it.each([
    "https://diceshock.com",
    "https://diceshock-behover-preview.hndppt.workers.dev",
    "https://diceshock-test.gahontian.workers.dev",
  ])("rejects acceptance config targeting %s", (apiOrigin) => {
    expect(() =>
      resolveMiniappConfig("acceptance", { appId, apiOrigin, storeMedia: {} }),
    ).toThrow("验收构建只允许使用隔离验收 API 地址");
  });

  it("accepts the explicit acceptance origin with an isolated session key", () => {
    expect(
      resolveMiniappConfig("acceptance", {
        appId,
        apiOrigin: acceptanceOrigin,
        storeMedia: {},
      }),
    ).toMatchObject({
      apiOrigin: acceptanceOrigin,
      sessionStorageKey: "diceshock-miniapp-acceptance-session",
    });
  });

  it("keeps the production session key for release builds", () => {
    expect(
      resolveMiniappConfig("release", {
        appId,
        apiOrigin: "https://diceshock.com",
        storeMedia: {},
      }),
    ).toMatchObject({
      apiOrigin: "https://diceshock.com",
      sessionStorageKey: "diceshock-miniapp-session",
    });
  });

  it.each([
    acceptanceOrigin,
    "https://example.workers.dev",
  ])("rejects release config targeting %s", (origin) => {
    expect(() =>
      resolveMiniappConfig("release", {
        appId,
        apiOrigin: origin,
        storeMedia: {},
      }),
    ).toThrow("正式构建只允许使用正式 API 地址");
  });

  it("uses a separate session key for local builds", () => {
    expect(resolveMiniappConfig("local", { storeMedia: {} })).toMatchObject({
      apiOrigin: "http://127.0.0.1:5173",
      sessionStorageKey: "diceshock-miniapp-local-session",
    });
  });

  it("still validates the HTTPS origin and appId", () => {
    expect(() =>
      resolveMiniappConfig("acceptance", {
        appId,
        apiOrigin: "http://diceshock-behover-acceptance.hndppt.workers.dev",
        storeMedia: {},
      }),
    ).toThrow("真实 HTTPS API 域名");
    expect(() =>
      resolveMiniappConfig("acceptance", {
        appId: "bad-appid",
        apiOrigin: acceptanceOrigin,
        storeMedia: {},
      }),
    ).toThrow("真实微信 appId");
  });
});
