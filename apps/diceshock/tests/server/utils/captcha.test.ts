import { describe, expect, it, vi } from "vitest";
import {
  CAPTCHA_DISABLED_UNTIL_KEY,
  captchaEnabled,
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
