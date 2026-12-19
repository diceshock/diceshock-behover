export type PhoneAuthDetail = {
  code?: string;
  errMsg?: string;
};

const PRIVACY_REQUIRED_MESSAGE =
  "请先同意隐私保护指引，再点击一次手机号快捷登录";

/**
 * Returns null when a phone code is available and the privacy state does not
 * block login. Otherwise returns a user-facing message that distinguishes
 * privacy denial, phone denial, cancellation and WeChat API failures.
 */
export function phoneAuthError(
  detail: PhoneAuthDetail,
  privacyNeeded: boolean,
): string | null {
  if (privacyNeeded) return PRIVACY_REQUIRED_MESSAGE;
  if (detail.code) return null;
  const message = (detail.errMsg ?? "").toLowerCase();
  if (
    message.includes("deny") ||
    message.includes("denied") ||
    message.includes("reject")
  )
    return "你已拒绝手机号授权，请重新点击并允许授权";
  if (message.includes("cancel")) return "你已取消手机号授权，可重新点击登录";
  if (
    message.includes("no permission") ||
    message.includes("unsupported") ||
    message.includes("not support") ||
    message.includes("system error") ||
    message.includes("fail")
  )
    return "微信手机号授权失败，请稍后重试";
  return "未获得手机号授权，请重试";
}

export { PRIVACY_REQUIRED_MESSAGE };
