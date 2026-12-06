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
    loggedIn: false,
  },
  onShow() {
    this.setData({ loggedIn: !!token(), cards: [] });
    if (token()) this.load();
  },
  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },
  login() {
    wx.navigateTo({ url: "/pages/login/index" });
  },
  load() {
    return this.run(async () => {
      const [{ myActives }, { trpgStores }] = await Promise.all([
        graphql(MyActivesDocument),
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
          cards: myActives.map((active) => toCard(active, storeNames, today)),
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
