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
  },
  /** Idempotency key reused while the same payload is retried. */
  key: null as string | null,
  payload: null as string | null,
  ownerToken: "",
  ownerVersion: 0,
  clearSession() {
    this.key = null;
    this.payload = null;
    this.ownerToken = "";
    this.ownerVersion = 0;
    if (this.disposed) return;
    this.setData({
      letters: [],
      hasMore: false,
      sent: false,
      message: "",
      error: "登录已过期，请重新登录",
    });
  },
  syncOwner(session: SessionSnapshot) {
    if (session.status === "unavailable") return false;
    if (session.status !== "authenticated") {
      if (!this.ownerToken) return false;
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
          error: "登录已过期，请重新登录",
        });
      return true;
    }
    const hadOwner = !!this.ownerToken;
    const changed =
      hadOwner &&
      (this.ownerToken !== session.token ||
        this.ownerVersion !== session.version);
    if (changed) {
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
    }
    this.ownerToken = session.token;
    this.ownerVersion = session.version;
    return changed;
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
    this.setData({ kind: e.currentTarget.dataset.kind });
  },
  input(e: WechatMiniprogram.Input) {
    this.setData({ message: e.detail.value });
  },
  refresh() {
    const session = snapshotSession();
    if (session.status === "unavailable") return Promise.resolve();
    this.syncOwner(session);
    if (session.status !== "authenticated") return Promise.resolve();
    return this.run(() => this.load(false));
  },
  more() {
    this.run(() => this.load(true));
  },
  async load(append: boolean) {
    const ownerToken = this.ownerToken;
    const ownerVersion = this.ownerVersion;
    if (!ownerToken) return;
    const previous = append ? this.data.letters : [];
    const { trpgMail } = await graphql(MailDocument, {
      offset: previous.length,
    });
    if (
      this.disposed ||
      this.ownerToken !== ownerToken ||
      this.ownerVersion !== ownerVersion ||
      sessionBoundState(ownerToken, ownerVersion) !== "current"
    )
      return;
    if (!this.disposed)
      this.setData({
        letters: [...previous, ...trpgMail],
        hasMore: trpgMail.length === 30,
      });
  },
  send() {
    const session = snapshotSession();
    if (session.status === "unavailable") {
      this.setData({ error: SESSION_UNAVAILABLE_MESSAGE });
      return;
    }
    const ownerChanged = this.syncOwner(session);
    if (session.status !== "authenticated") return this.login();
    if (ownerChanged) {
      this.setData({
        error: "账号已切换，上一账号的草稿已清空，请重新填写",
      });
      return;
    }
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
      await graphql(SendMailDocument, {
        kind: this.data.kind,
        message,
        requestId: key,
      });
      this.key = null;
      this.payload = null;
      if (!this.disposed) this.setData({ sent: true, message: "" });
      await this.load(false);
    });
  },
  again() {
    this.setData({ sent: false });
  },
});
