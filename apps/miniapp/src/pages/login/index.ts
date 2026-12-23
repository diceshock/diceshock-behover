import {
  auth,
  beginLoginAttempt,
  isLatestLoginAttempt,
  saveToken,
} from "../../services/client";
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
    navigationFailed: false,
  },
  verifyCompleted: false,
  loginAttempt: 0,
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
    if (this.disposed) return;
    wx.openPrivacyContract({
      fail: () => this.setData({ error: "无法打开隐私保护指引，请稍后重试" }),
    });
  },
  agree() {
    if (this.disposed) return;
    this.resolvePrivacy?.({ buttonId: "agree-privacy", event: "agree" });
    this.resolvePrivacy = null;
    this.setData({
      privacyNeeded: false,
      privacyAuthorized: true,
      error: "",
    });
  },
  decline() {
    if (this.disposed) return;
    this.resolvePrivacy?.({ event: "disagree" });
    this.resolvePrivacy = null;
    this.setData({
      privacyNeeded: false,
      privacyAuthorized: false,
      error: PRIVACY_REQUIRED_MESSAGE,
    });
  },
  phoneLogin(e: WechatMiniprogram.ButtonGetPhoneNumber) {
    if (this.disposed) return;
    if (this.data.submitting || this.verifyCompleted) return;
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
    const attempt = beginLoginAttempt();
    this.loginAttempt = attempt;
    this.setData({ submitting: true });
    void this.run(async () => {
      const isCurrent = () => !this.disposed && isLatestLoginAttempt(attempt);
      try {
        try {
          await requirePrivacy();
        } catch {
          if (!isCurrent()) return;
          if (!this.disposed)
            this.setData({
              privacyNeeded: true,
              privacyAuthorized: false,
            });
          throw new Error(PRIVACY_REQUIRED_MESSAGE);
        }
        if (!isCurrent()) return;
        const wxCode = await code();
        if (!isCurrent()) return;
        const result = await auth("verify", {
          code: wxCode,
          phoneCode,
        });
        if (!isCurrent()) return;
        const accessToken = result.accessToken;
        if (typeof accessToken !== "string" || accessToken.trim() === "")
          throw new Error("登录失败，请重试");
        this.finish(accessToken, attempt);
      } catch (error) {
        if (!isCurrent()) return;
        throw error;
      }
    }).finally(() => {
      if (
        this.loginAttempt === attempt &&
        !this.verifyCompleted &&
        !this.disposed
      )
        this.setData({ submitting: false });
    });
  },
  finish(accessToken: string, attempt: number) {
    if (!isLatestLoginAttempt(attempt)) return;
    try {
      saveToken(accessToken);
    } catch {
      this.verifyCompleted = false;
      if (!this.disposed) this.setData({ submitting: false });
      throw new Error("登录信息保存失败，请重试");
    }
    this.verifyCompleted = true;
    if (this.disposed) return;
    this.setData({ submitting: true, navigationFailed: false });
    this.navigateAfterLogin();
  },
  navigateAfterLogin() {
    if (this.disposed) return;
    try {
      wx.navigateBack({
        fail: () => this.redirectAfterLogin(),
      });
    } catch {
      this.redirectAfterLogin();
    }
  },
  redirectAfterLogin() {
    if (this.disposed) return;
    try {
      wx.redirectTo({
        url: "/pages/account/index",
        fail: () => this.navigationFailed(),
      });
    } catch {
      this.navigationFailed();
    }
  },
  navigationFailed() {
    if (this.disposed) return;
    this.setData({
      submitting: false,
      navigationFailed: true,
      error: "登录成功，但页面跳转失败，请点击进入账户重试",
    });
  },
  retryNavigation() {
    if (!this.verifyCompleted || this.disposed || this.data.submitting) return;
    this.setData({
      submitting: true,
      navigationFailed: false,
      error: "",
    });
    this.redirectAfterLogin();
  },
});
