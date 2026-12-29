import {
  ActiveDocument,
  type ActiveQuery,
  JoinActiveDocument,
  LeaveActiveDocument,
  ProfileDocument,
  RemoveActiveDocument,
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
    kindLabel: "桌游",
    sourceLabel: "玩家发起",
    participants: [] as Participant[],
    seatCount: 0,
    joined: false,
    isCreator: false,
    othersCount: 0,
  },
  activeId: "",
  clearSession() {
    if (this.disposed) return;
    this.setData({ joined: false, isCreator: false });
  },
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
    const othersCount = active.registrations.filter(
      (person) => !person.isWatching && person.userId !== active.creatorId,
    ).length;
    const activeView = active.boardGame
      ? {
          ...active,
          boardGame: {
            ...active.boardGame,
            coverUrl: mediaUrl(active.boardGame.coverUrl),
          },
        }
      : active;
    if (!this.disposed)
      this.setData({
        active: activeView,
        dateText: dateLabel(active.date),
        timeText: active.time ?? "时间待定",
        storeName,
        kindLabel:
          active.kind === "mahjong"
            ? `日麻 · ${active.format ?? "东风"}`
            : "桌游",
        sourceLabel: active.isOfficial ? "官方发布" : "玩家发起",
        participants,
        seatCount: active.registrations.filter((person) => !person.isWatching)
          .length,
        joined: active.registrations.some(
          (person) => person.userId === profileId,
        ),
        isCreator: !!profileId && active.creatorId === profileId,
        othersCount,
      });
    wx.setNavigationBarTitle({
      title: active.kind === "mahjong" ? "日麻约局" : "桌游约局",
    });
  },
  openGame() {
    const gameId = this.data.active?.boardGame?.id;
    if (!gameId) return;
    wx.navigateTo({
      url: `/pages/game/index?id=${encodeURIComponent(gameId)}`,
    });
  },
  onGameCoverError(
    e: WechatMiniprogram.TouchEvent<
      object,
      object,
      { gameId?: string; cover?: string }
    >,
  ) {
    const { gameId, cover } = e.currentTarget.dataset;
    const active = this.data.active;
    if (
      !gameId ||
      !cover ||
      active?.boardGame?.id !== gameId ||
      active.boardGame.coverUrl !== cover
    )
      return;
    this.setData({
      active: {
        ...active,
        boardGame: { ...active.boardGame, coverUrl: "" },
      },
    });
  },
  edit() {
    wx.navigateTo({
      url: `/pages/active-edit/index?id=${encodeURIComponent(this.activeId)}`,
    });
  },
  cancel() {
    if (this.data.othersCount > 0) {
      wx.showToast({
        title: "已有玩家报名，请联系门店取消",
        icon: "none",
      });
      return;
    }
    wx.showModal({
      title: "取消这个局",
      content: "取消后这个局会下架，其他玩家将看不到它。",
      success: (result) => {
        if (!result.confirm) return;
        this.run(async () => {
          await graphql(RemoveActiveDocument, { id: this.activeId });
          wx.navigateBack();
        });
      },
    });
  },
  report() {
    const title = this.data.active?.title ?? "";
    wx.navigateTo({
      url: `/pages/mailbox/index?report=${encodeURIComponent(title)}&id=${encodeURIComponent(this.activeId)}`,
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
      title: active
        ? `${active.title} · ${this.data.kindLabel}约局`
        : "骰子奇兵约局",
      path: `/pages/active/index?id=${encodeURIComponent(this.activeId)}`,
    };
  },
});
