import {
  MyActivesDocument,
  type MyActivesQuery,
  StoresDocument,
} from "../../graphql/__generated__/operations";
import { graphql, token } from "../../services/client";
import { dateLabel } from "../../utils/feed";
import { definePage } from "../../utils/page";

type ActiveItem = MyActivesQuery["myActives"][number];

type GroupCard = {
  id: string;
  title: string;
  kindLabel: string;
  dateText: string;
  timeText: string;
  storeName: string;
  countText: string;
  statusLabel: string;
  statusKind: "open" | "hot" | "done" | "closed";
};

function toCard(
  active: ActiveItem,
  storeNames: Map<string, string>,
  today: string,
): GroupCard {
  const registered = active.registrations.length;
  const full = registered >= active.maxPlayers;
  const expired = active.date < today;
  const remaining = Math.max(0, active.maxPlayers - registered);
  return {
    id: active.id,
    title: active.title,
    kindLabel:
      active.kind === "mahjong" ? `日麻 · ${active.format ?? "东风"}` : "桌游",
    dateText: dateLabel(active.date),
    timeText: active.time ?? "时间待定",
    storeName: storeNames.get(active.storeId ?? "") ?? "",
    countText: `${registered} / ${active.maxPlayers} 人`,
    statusLabel: expired ? "已结束" : full ? "已满" : "招募中",
    statusKind: expired
      ? "closed"
      : full
        ? "done"
        : remaining <= 2
          ? "hot"
          : "open",
  };
}

definePage({
  data: {
    cards: [] as GroupCard[],
    hasMore: false,
    loggedIn: false,
  },
  clearSession() {
    if (this.disposed) return;
    this.setData({
      loggedIn: false,
      cards: [],
      hasMore: false,
      error: "登录已过期，请重新登录",
    });
  },
  onShow() {
    this.setData({ loggedIn: !!token(), cards: [] });
    if (token()) this.load(false);
  },
  onPullDownRefresh() {
    this.load(false).finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (this.data.hasMore) this.load(true);
  },
  more() {
    if (this.data.hasMore) this.load(true);
  },
  retry() {
    this.load(false);
  },
  login() {
    wx.navigateTo({ url: "/pages/login/index" });
  },
  load(append: boolean) {
    return this.run(async () => {
      const previous = append ? this.data.cards : [];
      const [{ myActives }, { trpgStores }] = await Promise.all([
        graphql(MyActivesDocument, {
          offset: previous.length,
          limit: 20,
        }),
        graphql(StoresDocument),
      ]);
      const storeNames = new Map(
        trpgStores.map((store) => [store.id, store.name]),
      );
      const today = new Date(Date.now() + 8 * 3600000)
        .toISOString()
        .slice(0, 10);
      if (!this.disposed)
        this.setData({
          cards: [
            ...previous,
            ...myActives.map((active) => toCard(active, storeNames, today)),
          ],
          hasMore: myActives.length === 20,
        });
    });
  },
  open(e: WechatMiniprogram.TouchEvent<object, object, { id: string }>) {
    wx.navigateTo({
      url: `/pages/active/index?id=${encodeURIComponent(e.currentTarget.dataset.id)}`,
    });
  },
  create() {
    wx.navigateTo({ url: "/pages/active-edit/index" });
  },
});
