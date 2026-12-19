import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPTCHA_DISABLED_UNTIL_KEY,
  captchaEnabled,
  verifyCaptchaToken,
} from "@/server/utils/captcha";

function env(sceneId: string | null, disabledUntil: string | null) {
  return {
    CAPTCHA_PREFIX: "test-prefix",
    CAPTCHA_SCENE_ID: sceneId,
    KV: {
      get: vi.fn(async (key: string) =>
        key === CAPTCHA_DISABLED_UNTIL_KEY ? disabledUntil : null,
      ),
    },
  } as unknown as Parameters<typeof captchaEnabled>[0];
}

const credentials = {
  ALIBABA_CLOUD_ACCESS_KEY_ID: "test-key",
  ALIBABA_CLOUD_ACCESS_KEY_SECRET: "test-secret",
};

afterEach(() => vi.unstubAllGlobals());

describe("captcha policy", () => {
  it("is off when no scene id is configured", async () => {
    expect(await captchaEnabled(env(null, null))).toBe(false);
  });

  it("is on by default when configured", async () => {
    expect(await captchaEnabled(env("scene", null))).toBe(true);
  });

  it("is off while an operator has disabled it", async () => {
    expect(await captchaEnabled(env("scene", "4102444800000"))).toBe(false);
  });
});

describe("captcha verification", () => {
  it("fails closed when credentials are missing and the caller requires it", async () => {
    expect(await verifyCaptchaToken({}, "token", "scene")).toBe(true);
    expect(
      await verifyCaptchaToken({}, "token", "scene", { failClosed: true }),
    ).toBe(false);
  });

  it("fails closed when the remote API errors and the caller requires it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(
      await verifyCaptchaToken(credentials, "token", "scene", {
        failClosed: true,
      }),
    ).toBe(false);
    expect(await verifyCaptchaToken(credentials, "token", "scene")).toBe(true);
  });

  it("rejects an invalid token even in fail-open mode", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ Result: { VerifyResult: false } }),
      ),
    );
    expect(await verifyCaptchaToken(credentials, "token", "scene")).toBe(
      false,
    );
    expect(
      await verifyCaptchaToken(credentials, "token", "scene", {
        failClosed: true,
      }),
    ).toBe(false);
  });
});
