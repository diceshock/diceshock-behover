import { describe, expect, it } from "vitest";
import { priceDetail, priceText } from "../src/utils/session";

describe("session fee copy", () => {
  it("formats whole-yuan fees", () => {
    expect(priceText(11800)).toBe("¥118 / 人");
  });

  it("keeps cents for non-integer yuan", () => {
    expect(priceText(11850)).toBe("¥118.50 / 人");
  });

  it("falls back to pay-at-store when the fee is zero", () => {
    expect(priceText(0)).toBe("到店支付");
    expect(priceText(-1)).toBe("到店支付");
  });

  it("describes how the fee is collected", () => {
    expect(priceDetail(11800)).toBe("到场后向门店支付");
    expect(priceDetail(0)).toBe("到店按门店价格支付");
  });
});
