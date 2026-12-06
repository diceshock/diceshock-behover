import {
  ActiveDocument,
  type ActiveQuery,
  JoinActiveDocument,
  LeaveActiveDocument,
  ProfileDocument,
  StoresDocument,
} from "../../graphql/__generated__/operations";
import { graphql, mediaUrl, token } from "../../services/client";
import { dateLabel } from "../../utils/feed";
import { definePage } from "../../utils/page";

type ActiveDetail = ActiveQuery["active"];

type Participant = {
  id: string;
  nickname: string;
  avatarUrl: string;
  initial: string;
  isWatching: boolean;
};

definePage({
  data: {
    active: null as ActiveDetail | null,
    dateText: "",
    timeText: "",
    storeName: "",
    participants: [] as Participant[],
    joined: false,
    isCreator: false,
  },
  activeId: "",
  onLoad(options: Record<string, string | undefined>) {
    this.activeId = options.id ?? "";
  },
  onShow() {
    if (this.activeId) this.reload();
    else this.setData({ error: "约局链接无效" });
  },
  reload() {
    return this.run(() => this.load());
  },
  async load() {
    const [{ active }, stores] = await Promise.all([
      graphql(ActiveDocument, { id: this.activeId }),
      graphql(StoresDocument),
    ]);
    let profileId = "";
    if (token()) {
      try {
        const { trpgProfile } = await graphql(ProfileDocument);
        profileId = trpgProfile.id;
      } catch {
        // A stale token should not block browsing the group.
        profileId = "";
      }
    }
    const storeName =
      stores.trpgStores.find((store) => store.id === active.storeId)?.name ??
      "";
    const participants: Participant[] = active.registrations.map((person) => ({
      id: person.id,
      nickname: person.nickname ?? "匿名玩家",
      avatarUrl: mediaUrl(person.avatarUrl),
      initial: (person.nickname ?? "?").slice(0, 1),
      isWatching: person.isWatching,
    }));
    if (!this.disposed)
      this.setData({
        active,
        dateText: dateLabel(active.date),
        timeText: active.time ?? "时间待定",
        storeName,
        participants,
        joined: active.registrations.some(
          (person) => person.userId === profileId,
        ),
        isCreator: !!profileId && active.creatorId === profileId,
      });
  },
  join() {
    if (!token()) {
      wx.navigateTo({ url: "/pages/login/index" });
      return;
    }
    this.run(async () => {
      await graphql(JoinActiveDocument, {
        input: { activeId: this.activeId },
      });
      await this.load();
      wx.showToast({ title: "已加入", icon: "success" });
    });
  },
  leave() {
    this.run(async () => {
      await graphql(LeaveActiveDocument, { activeId: this.activeId });
      await this.load();
      wx.showToast({ title: "已取消", icon: "none" });
    });
  },
  onShareAppMessage() {
    const active = this.data.active;
    return {
      title: active ? `${active.title} · 桌游约局` : "骰子奇兵桌游约局",
      path: `/pages/active/index?id=${encodeURIComponent(this.activeId)}`,
    };
  },
});
