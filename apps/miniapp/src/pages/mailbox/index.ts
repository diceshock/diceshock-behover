import {
  MailDocument,
  type MailQuery,
  SendMailDocument,
} from "../../graphql/__generated__/operations";
import {
  graphql,
  SESSION_UNAVAILABLE_MESSAGE,
  type SessionSnapshot,
  sessionBoundState,
  snapshotSession,
} from "../../services/client";
import { definePage } from "../../utils/page";
import { requestId } from "../../utils/request-id";

definePage({
  data: {
    kind: "suggestion",
    message: "",
    sent: false,
    letters: [] as MailQuery["trpgMail"],
    hasMore: false,
    sessionUnavailable: true,
  },
  /** Idempotency key reused while the same payload is retried. */
  key: null as string | null,
  payload: null as string | null,
  ownerStatus: "unknown" as "unknown" | "anonymous" | "authenticated",
  ownerToken: "",
  ownerVersion: 0,
  refreshWanted: false,
  refreshDraining: false,
  clearSession() {
    this.key = null;
    this.payload = null;
    this.ownerStatus = "anonymous";
    this.ownerToken = "";
    this.ownerVersion = 0;
    this.refreshWanted = false;
    if (this.disposed) return;
    this.setData({
      letters: [],
      hasMore: false,
      sent: false,
      message: "",
      sessionUnavailable: false,
      error: "登录已过期，请重新登录",
    });
  },
  isOwnerCurrent(ownerToken: string, ownerVersion: number) {
    return (
      this.ownerStatus === "authenticated" &&
      this.ownerToken === ownerToken &&
      this.ownerVersion === ownerVersion &&
      sessionBoundState(ownerToken, ownerVersion) === "current"
    );
  },
  handleUnavailableSession(session: SessionSnapshot) {
    this.refreshWanted = false;
    if (
      this.ownerStatus === "authenticated" &&
      session.version !== this.ownerVersion
    ) {
      this.ownerStatus = "unknown";
      this.ownerToken = "";
      this.ownerVersion = 0;
      this.key = null;
      this.payload = null;
      if (!this.disposed)
        this.setData({
          letters: [],
          hasMore: false,
          sent: false,
          message: "",
          sessionUnavailable: true,
          error: SESSION_UNAVAILABLE_MESSAGE,
        });
      return;
    }
    if (this.disposed) return;
    this.setData({
      sessionUnavailable: true,
      error: SESSION_UNAVAILABLE_MESSAGE,
    });
  },
  syncOwner(session: SessionSnapshot) {
    if (session.status === "unavailable") {
      this.handleUnavailableSession(session);
      return false;
    }
    if (this.data.sessionUnavailable && !this.disposed)
      this.setData({ sessionUnavailable: false, error: "" });
    if (session.status !== "authenticated") {
      const hadPrivate =
        this.ownerStatus === "authenticated" || !!this.ownerToken;
      this.ownerStatus = "anonymous";
      this.ownerToken = "";
      this.ownerVersion = session.version;
      if (hadPrivate) {
        this.key = null;
        this.payload = null;
        if (!this.disposed)
          this.setData({
            letters: [],
            hasMore: false,
            sent: false,
            message: "",
            error: "登录已过期，请重新登录",
          });
        return true;
      }
      return false;
    }
    const previousStatus = this.ownerStatus;
    const changed =
      previousStatus === "authenticated" &&
      (this.ownerToken !== session.token ||
        this.ownerVersion !== session.version);
    const unconfirmed = previousStatus === "unknown";
    this.ownerStatus = "authenticated";
    this.ownerToken = session.token;
    this.ownerVersion = session.version;
    if (changed || unconfirmed) {
      this.key = null;
      this.payload = null;
      if (!this.disposed)
        this.setData({
          letters: [],
          hasMore: false,
          sent: false,
          message: "",
          error: "",
        });
      return true;
    }
    return false;
  },
  onLoad(options: Record<string, string | undefined>) {
    const report = options.report;
    if (report) {
      const activeId = options.id ? `（约局 ID：${options.id}）` : "";
      this.setData({
        kind: "report",
        message: `举报约局：${decodeURIComponent(report)}${activeId}。请说明问题：`,
      });
    }
  },
  onShow() {
    void this.refresh();
  },
  login() {
    wx.navigateTo({ url: "/pages/login/index" });
  },
  choose(e: WechatMiniprogram.TouchEvent<object, object, { kind: string }>) {
    if (this.data.sessionUnavailable || this.ownerStatus === "unknown") return;
    this.setData({ kind: e.currentTarget.dataset.kind });
  },
  input(e: WechatMiniprogram.Input) {
    if (this.data.sessionUnavailable || this.ownerStatus === "unknown") return;
    this.setData({ message: e.detail.value });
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
        if (
          this.ownerStatus !== "authenticated" ||
          !this.ownerToken ||
          this.data.sessionUnavailable
        )
          continue;
        await this.run(() => this.load(false));
      }
    } finally {
      this.refreshDraining = false;
      if (this.refreshWanted && !this.disposed) {
        this.refreshDraining = false;
        void this.drainRefresh();
      }
    }
  },
  refresh() {
    const session = snapshotSession();
    if (session.status === "unavailable") {
      this.handleUnavailableSession(session);
      return Promise.resolve();
    }
    this.syncOwner(session);
    if (session.status !== "authenticated") {
      this.refreshWanted = false;
      return Promise.resolve();
    }
    this.refreshWanted = true;
    return this.drainRefresh();
  },
  more() {
    if (
      this.disposed ||
      this.data.sessionUnavailable ||
      this.ownerStatus !== "authenticated" ||
      !this.ownerToken
    )
      return;
    this.run(() => this.load(true));
  },
  async load(append: boolean) {
    const ownerToken = this.ownerToken;
    const ownerVersion = this.ownerVersion;
    if (!ownerToken || this.ownerStatus !== "authenticated") return;
    const previous = append ? this.data.letters : [];
    let trpgMail: MailQuery["trpgMail"];
    try {
      ({ trpgMail } = await graphql(MailDocument, {
        offset: previous.length,
      }));
    } catch (error) {
      if (!this.isOwnerCurrent(ownerToken, ownerVersion)) return;
      throw error;
    }
    if (this.disposed || !this.isOwnerCurrent(ownerToken, ownerVersion)) return;
    this.setData({
      letters: [...previous, ...trpgMail],
      hasMore: trpgMail.length === 30,
    });
  },
  send() {
    const session = snapshotSession();
    if (session.status === "unavailable") {
      this.handleUnavailableSession(session);
      return;
    }
    const ownerChanged = this.syncOwner(session);
    if (session.status !== "authenticated") return this.login();
    if (ownerChanged) {
      this.setData({
        error: "账号或登录状态已更新，请重新填写后再发送",
      });
      return;
    }
    const ownerToken = this.ownerToken;
    const ownerVersion = this.ownerVersion;
    return this.run(async () => {
      const message = this.data.message.trim();
      if (message.length < 2) throw new Error("请填写至少两个字的来信");
      const payload = JSON.stringify([this.data.kind, message]);
      let key = this.key;
      if (this.payload !== payload || !key) {
        key = requestId();
        this.payload = payload;
        this.key = key;
      }
      try {
        await graphql(SendMailDocument, {
          kind: this.data.kind,
          message,
          requestId: key,
        });
      } catch (error) {
        if (!this.isOwnerCurrent(ownerToken, ownerVersion)) return;
        throw error;
      }
      if (!this.isOwnerCurrent(ownerToken, ownerVersion)) return;
      this.key = null;
      this.payload = null;
      if (!this.disposed) this.setData({ sent: true, message: "" });
      await this.load(false);
    });
  },
  again() {
    if (this.data.sessionUnavailable || this.ownerStatus === "unknown") return;
    this.setData({ sent: false });
  },
});
