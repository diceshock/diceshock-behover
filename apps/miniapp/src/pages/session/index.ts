import { storeMedia } from "../../config";
import {
  JoinDocument,
  SessionDocument,
  WithdrawDocument,
} from "../../graphql/__generated__/operations";
import { graphql, mediaUrl, token } from "../../services/client";
import type { StoreMedia } from "../../types/store-media";
import { definePage, showModal } from "../../utils/page";
import { type SessionView, sessionView } from "../../utils/session";

type Participant = {
  id: string;
  nickname: string;
  avatarUrl: string;
  initial: string;
};

definePage({
  data: {
    session: null as SessionView | null,
    media: null as StoreMedia | null,
    participants: [] as Participant[],
  },
  sessionId: "",
  clearSession() {
    if (this.disposed) return;
    const session = this.data.session;
    this.setData({
      ...(session
        ? { session: sessionView({ ...session, booking: undefined }) }
        : {}),
      error: "登录已过期，请重新登录",
    });
  },
  onLoad(options: Record<string, string | undefined>) {
    this.sessionId = options.id ?? "";
  },
  onShow() {
    if (this.sessionId) this.reload();
    else this.setData({ error: "场次链接无效" });
  },
  reload() {
    return this.run(() => this.load());
  },
  async load() {
    const { trpgSession, trpgParticipants } = await graphql(SessionDocument, {
      id: this.sessionId,
    });
    if (!this.disposed)
      this.setData({
        session: sessionView(trpgSession),
        media: (trpgSession.storeId && storeMedia[trpgSession.storeId]) || null,
        participants: trpgParticipants.map((person) => ({
          id: person.id,
          nickname: person.nickname,
          avatarUrl: mediaUrl(person.avatarUrl),
          initial: person.nickname.slice(0, 1),
        })),
      });
  },
  join() {
    if (!token()) return wx.navigateTo({ url: "/pages/login/index" });
    this.run(async () => {
      await graphql(JoinDocument, { id: this.sessionId });
      await this.load();
    });
  },
  async withdraw() {
    const result = await showModal({
      title: "取消报名",
      content: "取消后席位会释放，确定继续吗？",
    });
    if (result?.confirm)
      this.run(async () => {
        await graphql(WithdrawDocument, { id: this.sessionId });
        await this.load();
      });
  },
  login() {
    wx.navigateTo({ url: "/pages/login/index" });
  },
  preview() {
    const url = this.data.media?.image;
    if (url) wx.previewImage({ urls: [url] });
  },
  imageError() {
    this.setData({ "media.image": "" });
  },
  call() {
    const phone = this.data.media?.phone;
    if (phone) wx.makePhoneCall({ phoneNumber: phone });
  },
  copyWechat() {
    const wechat = this.data.media?.wechat;
    if (wechat) wx.setClipboardData({ data: wechat });
  },
  copyAddress() {
    const address = this.data.session?.address;
    if (address) wx.setClipboardData({ data: address });
  },
  onShareAppMessage() {
    const session = this.data.session;
    const seats = session
      ? session.confirmedCount >= session.minimum
        ? "已成团"
        : `还差 ${session.minimum - session.confirmedCount} 人成团`
      : "";
    return {
      title: session ? `${session.title} · ${seats}` : "骰子奇兵跑团",
      path: `/pages/session/index?id=${encodeURIComponent(this.sessionId)}`,
    };
  },
});
