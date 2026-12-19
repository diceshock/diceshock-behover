import { auth, saveToken } from "../../services/client";
import { definePage } from "../../utils/page";
import {
  PRIVACY_REQUIRED_MESSAGE,
  phoneAuthError,
} from "../../utils/phone-auth";

// Executor form: Promise.withResolvers is ES2024, beyond the WeChat baseline.
const code = () =>
  new Promise<string>((resolve, reject) =>
    wx.login({
      success: (r) =>
        r.code ? resolve(r.code) : reject(new Error("微信登录失败")),
      fail: () => reject(new Error("微信登录失败")),
    }),
  );

const requirePrivacy = () =>
  new Promise<void>((resolve, reject) =>
    wx.requirePrivacyAuthorize({
      success: () => resolve(),
      fail: () => reject(new Error("需同意隐私保护指引才能登录")),
    }),
  );

definePage({
  data: {
    privacyNeeded: false,
    privacyAuthorized: true,
    submitting: false,
  },
  verifyCompleted: false,
  resolvePrivacy: null as WechatMiniprogram.PrivacyResolve | null,
  privacyListener:
    null as WechatMiniprogram.NeedPrivacyAuthorizationListener | null,
  onLoad() {
    const listener: WechatMiniprogram.NeedPrivacyAuthorizationListener = (
      resolve,
    ) => {
      this.resolvePrivacy = resolve;
      this.setData({ privacyNeeded: true, privacyAuthorized: false });
    };
    this.privacyListener = listener;
    wx.onNeedPrivacyAuthorization(listener);
    // Ask up front so the single phone-login button works on first tap.
    wx.getPrivacySetting?.({
      success: (setting) => {
        if (!this.disposed) {
          this.setData({
            privacyNeeded: setting.needAuthorization,
            privacyAuthorized: !setting.needAuthorization,
          });
        }
      },
    });
  },
  onUnload() {
    if (this.privacyListener)
      wx.offNeedPrivacyAuthorization?.(this.privacyListener);
    this.resolvePrivacy?.({ event: "disagree" });
    this.resolvePrivacy = null;
  },
  openPrivacy() {
    wx.openPrivacyContract({
      fail: () => this.setData({ error: "无法打开隐私保护指引，请稍后重试" }),
    });
  },
  agree() {
    this.resolvePrivacy?.({ buttonId: "agree-privacy", event: "agree" });
    this.resolvePrivacy = null;
    this.setData({
      privacyNeeded: false,
      privacyAuthorized: true,
      error: "",
    });
  },
  decline() {
    this.resolvePrivacy?.({ event: "disagree" });
    this.resolvePrivacy = null;
    this.setData({
      privacyNeeded: false,
      privacyAuthorized: false,
      error: PRIVACY_REQUIRED_MESSAGE,
    });
  },
  phoneLogin(e: WechatMiniprogram.ButtonGetPhoneNumber) {
    if (this.data.submitting) return;
    const privacyBlocked =
      this.data.privacyNeeded || !this.data.privacyAuthorized;
    const authError = phoneAuthError(e.detail, privacyBlocked);
    if (authError) {
      this.setData({
        error: authError,
        ...(privacyBlocked ? { privacyNeeded: true } : {}),
      });
      return;
    }
    const phoneCode = e.detail.code;
    if (!phoneCode) return;
    this.setData({ submitting: true });
    void this.run(async () => {
      try {
        await requirePrivacy();
      } catch {
        if (!this.disposed)
          this.setData({
            privacyNeeded: true,
            privacyAuthorized: false,
          });
        throw new Error(PRIVACY_REQUIRED_MESSAGE);
      }
      if (this.disposed) return;
      const result = await auth("verify", {
        code: await code(),
        phoneCode,
      });
      if (this.disposed) return;
      if (!result.accessToken) throw new Error("登录失败，请重试");
      this.finish(result.accessToken);
    }).finally(() => {
      if (!this.verifyCompleted && !this.disposed)
        this.setData({ submitting: false });
    });
  },
  finish(accessToken: string) {
    this.verifyCompleted = true;
    if (!this.disposed) this.setData({ submitting: true });
    saveToken(accessToken);
    wx.navigateBack({
      fail: () => wx.redirectTo({ url: "/pages/account/index" }),
    });
  },
});
