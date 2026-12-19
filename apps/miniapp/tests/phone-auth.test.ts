import { describe, expect, it } from "vitest";
import {
  PRIVACY_REQUIRED_MESSAGE,
  phoneAuthError,
} from "../src/utils/phone-auth";

describe("phone authorization error classification", () => {
  it("accepts a code when privacy is already authorized", () => {
    expect(phoneAuthError({ code: "phone-code" }, false)).toBeNull();
  });

  it("reports privacy authorization before phone denial", () => {
    expect(
      phoneAuthError({ errMsg: "getPhoneNumber:fail user deny" }, true),
    ).toBe(PRIVACY_REQUIRED_MESSAGE);
  });

  it("distinguishes denial, cancellation and API failures", () => {
    expect(
      phoneAuthError({ errMsg: "getPhoneNumber:fail user deny" }, false),
    ).toContain("拒绝手机号授权");
    expect(
      phoneAuthError({ errMsg: "getPhoneNumber:fail cancel" }, false),
    ).toContain("取消手机号授权");
    expect(
      phoneAuthError({ errMsg: "getPhoneNumber:fail system error" }, false),
    ).toContain("授权失败");
    expect(
      phoneAuthError({ errMsg: "getPhoneNumber:fail no permission" }, false),
    ).toContain("授权失败");
  });
});
