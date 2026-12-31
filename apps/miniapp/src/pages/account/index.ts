import {
  ProfileDocument,
  type ProfileQuery,
  RecordsDocument,
  UpdateTrpgNicknameDocument,
} from "../../graphql/__generated__/operations";
import {
  auth,
  clearToken,
  graphql,
  mediaUrl,
  qrConfirm,
  sessionBoundState,
  snapshotSession,
  token,
  uploadAvatar,
} from "../../services/client";
import { definePage } from "../../utils/page";
import { type SessionView, sessionView } from "../../utils/session";

type Profile = ProfileQuery["trpgProfile"] & {
  balanceText: string;
  avatarUrl: string;
  initial: string;
};

function profileView(profile: ProfileQuery["trpgProfile"]): Profile {
  return {
    ...profile,
    avatarUrl: mediaUrl(profile.avatarUrl),
    initial: profile.nickname.slice(0, 1),
    balanceText: (profile.balanceCents / 100).toFixed(2),
  };
}

definePage({
  data: {
    profile: null as Profile | null,
    loggedIn: false,
    archive: false,
    records: [] as SessionView[],
    hasMore: false,
    nicknameDraft: "",
  },
  sessionEpoch: 0,
  refreshWanted: false,
  refreshDraining: false,
  clearSession() {
    this.refreshWanted = false;
    if (this.disposed) return;
    this.setData({
      loggedIn: false,
      profile: null,
      records: [],
      hasMore: false,
      nicknameDraft: "",
      error: "登录已过期，请重新登录",
    });
  },
  onShow() {
    const loggedIn = !!token();
    this.sessionEpoch += 1;
    this.setData({ loggedIn, profile: null, records: [], hasMore: false });
    if (loggedIn) {
      void this.reload();
    } else {
      this.refreshWanted = false;
    }
  },
  login() {
    wx.navigateTo({ url: "/pages/login/index" });
  },
  reload() {
    this.refreshWanted = true;
    return this.drainRefresh();
  },
  async drainRefresh() {
    if (this.refreshDraining) return;
    this.refreshDraining = true;
    try {
      while (this.refreshWanted && !this.disposed) {
        if (this.data.busy) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          continue;
        }
        this.refreshWanted = false;
        if (!token()) continue;
        await this.run(() => this.loadAccount());
      }
    } finally {
      this.refreshDraining = false;
      // A refresh requested just as the loop exits must not be stranded.
      if (this.refreshWanted && !this.disposed) {
        this.refreshDraining = false;
        void this.drainRefresh();
      }
    }
  },
  async loadAccount() {
    const epoch = this.sessionEpoch;
    const { trpgProfile } = await graphql(ProfileDocument);
    if (
      this.disposed ||
      epoch !== this.sessionEpoch ||
      !this.data.loggedIn ||
      !token()
    )
      return;
    this.setData({
      profile: profileView(trpgProfile),
      nicknameDraft: trpgProfile.nickname,
    });
    await this.loadRecords(false);
  },
  async reloadProfile() {
    const epoch = this.sessionEpoch;
    const { trpgProfile } = await graphql(ProfileDocument);
    if (
      this.disposed ||
      epoch !== this.sessionEpoch ||
      !this.data.loggedIn ||
      !token()
    )
      return;
    this.setData({
      profile: profileView(trpgProfile),
      nicknameDraft: trpgProfile.nickname,
    });
  },
  nicknameInput(e: WechatMiniprogram.Input) {
    this.setData({ nicknameDraft: e.detail.value });
  },
  saveNickname() {
    const nickname = this.data.nicknameDraft.trim();
    if (!nickname || nickname.length > 30) {
      this.setData({ error: "昵称请填写 1 到 30 个字" });
      return;
    }
    this.run(async () => {
      const { updateTrpgNickname } = await graphql(UpdateTrpgNicknameDocument, {
        nickname,
      });
      if (updateTrpgNickname?.success !== true)
        throw new Error("昵称更新失败，请重试");
      await this.reloadProfile();
      wx.showToast({ title: "昵称已更新", icon: "success" });
    });
  },
  chooseAvatar(e: { detail: { avatarUrl?: string } }) {
    const filePath = e.detail.avatarUrl;
    if (!filePath) return;
    this.run(async () => {
      await uploadAvatar(filePath);
      await this.reloadProfile();
      wx.showToast({ title: "头像已更新", icon: "success" });
    });
  },
  async loadRecords(append: boolean) {
    const epoch = this.sessionEpoch;
    const previous = append ? this.data.records : [];
    const { trpgMyRecords } = await graphql(RecordsDocument, {
      archive: this.data.archive,
      offset: previous.length,
    });
    if (
      this.disposed ||
      epoch !== this.sessionEpoch ||
      !this.data.loggedIn ||
      !token()
    )
      return;
    this.setData({
      records: [...previous, ...trpgMyRecords.items.map(sessionView)],
      hasMore: trpgMyRecords.hasMore,
    });
  },
  changeMode(
    e: WechatMiniprogram.TouchEvent<object, object, { archive?: string }>,
  ) {
    if (this.data.busy) return;
    this.setData({
      archive: e.currentTarget.dataset.archive === "yes",
      records: [],
    });
    this.run(() => this.loadRecords(false));
  },
  more() {
    this.run(() => this.loadRecords(true));
  },
  scanLogin() {
    wx.scanCode({
      success: (res) => {
        const text = res.result ?? "";
        const prefix = "ds-login:";
        if (!text.startsWith(prefix)) {
          wx.showToast({ title: "不是后台登录二维码", icon: "none" });
          return;
        }
        const qrId = text.slice(prefix.length);
        this.run(async () => {
          await qrConfirm(qrId);
          wx.showModal({
            title: "登录成功",
            content: "电脑上的后台页面会自动进入，这里可以关掉了。",
            showCancel: false,
          });
        });
      },
      fail: () => wx.showToast({ title: "未完成扫码", icon: "none" }),
    });
  },
  logout() {
    const session = snapshotSession();
    const sessionToken = session.token;
    this.run(async () => {
      let failure: unknown;
      try {
        await auth("logout");
      } catch (error) {
        failure = error;
      }
      if (
        sessionToken &&
        sessionBoundState(sessionToken, session.version) === "changed"
      )
        return;
      try {
        clearToken();
      } finally {
        this.refreshWanted = false;
        this.sessionEpoch += 1;
        if (!this.disposed)
          this.setData({
            loggedIn: false,
            profile: null,
            records: [],
            hasMore: false,
            nicknameDraft: "",
          });
      }
      if (failure) throw failure;
    });
  },
});
