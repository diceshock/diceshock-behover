import { storeMedia } from "../../config";
import {
  ActivesDocument,
  type ActivesQuery,
  SessionsDocument,
  type SessionsQuery,
} from "../../graphql/__generated__/operations";
import {
  graphql,
  onSessionChanged,
  SESSION_UNAVAILABLE_MESSAGE,
  sessionSnapshotState,
  snapshotSession,
} from "../../services/client";
import { recruitmentBoard } from "../../utils/board";
import {
  type ActiveItem,
  buildFeed,
  dateTabFilters,
  type FeedGroup,
} from "../../utils/feed";
import { definePage } from "../../utils/page";

type Branch = {
  id: string;
  name: string;
  address: string | null;
  upcoming: number;
  art: string;
  cover: string;
};

type DateTabKey = "" | "today" | "tomorrow" | "weekend";
type KindKey = "" | "trpg" | "board" | "mahjong";

/** At most one automatic retry after a response was discarded as stale. */
const STALE_RELOAD_LIMIT = 1;

type SessionSnapshot = ReturnType<typeof snapshotSession>;
type SessionPhase = "current" | "changed" | "unavailable";

function sessionPhase(snapshot: SessionSnapshot): SessionPhase {
  const state = sessionSnapshotState(snapshot);
  if (state === "changed") return "changed";
  if (state === "unavailable" || snapshot.status === "unavailable")
    return "unavailable";
  return "current";
}

definePage({
  data: {
    kind: "" as KindKey,
    kindTabs: [
      { key: "", label: "全部" },
      { key: "trpg", label: "跑团" },
      { key: "board", label: "桌游" },
      { key: "mahjong", label: "日麻" },
    ] as Array<{ key: KindKey; label: string }>,
    branches: [] as Branch[],
    branch: "",
    storeIndex: 0,
    storeLabels: ["全部门店"] as string[],
    storeLabel: "全部门店",
    rule: "",
    ruleLabels: ["全部规则"] as string[],
    tag: "",
    available: false,
    dateTab: "" as DateTabKey,
    dateTabs: [
      { key: "", label: "全部" },
      { key: "today", label: "今天" },
      { key: "tomorrow", label: "明天" },
      { key: "weekend", label: "周末" },
    ] as Array<{ key: DateTabKey; label: string }>,
    queryFrom: "",
    queryTo: "",
    queryRule: "",
    queryTag: "",
    queryAvailable: false,
    filtersOpen: false,
    sessions: [] as SessionsQuery["trpgSessions"]["items"],
    actives: [] as ActiveItem[],
    feed: [] as FeedGroup[],
    feedTotal: 0,
    hasMore: false,
    activesHasMore: false,
  },
  activesOffset: 0,
  feedSessionVersion: -1,
  sessionChangedStop: null as (() => void) | null,
  onLoad() {
    this.sessionChangedStop?.();
    // clearToken() (normal logout) and saveToken() (account switch) notify
    // this immediately, even without an HTTP 401 and before the next onShow.
    this.sessionChangedStop = onSessionChanged(() => {
      if (this.disposed) return;
      this.feedSessionVersion = -1;
      this.clearFeedBookings();
    });
  },
  onUnload() {
    this.sessionChangedStop?.();
    this.sessionChangedStop = null;
  },
  onShow() {
    const snapshot = snapshotSession();
    if (
      this.feedSessionVersion !== -1 &&
      this.feedSessionVersion !== snapshot.version
    ) {
      // Account switched (or signed out) while this tab stayed loaded. Strip
      // the previous account's booking labels before fetching the next page.
      this.clearFeedBookings();
    }
    this.load(false);
  },
  clearFeedBookings() {
    if (this.disposed) return;
    this.setData({
      sessions: this.data.sessions.map((session) => ({
        ...session,
        booking: null,
      })),
    });
    this.rebuildFeed();
  },
  clearSession() {
    this.feedSessionVersion = -1;
    this.clearFeedBookings();
  },
  onPullDownRefresh() {
    this.load(false).finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (this.data.hasMore || this.data.activesHasMore) this.load(true);
  },
  sessionCards() {
    const cards = recruitmentBoard(this.data.sessions).flatMap(
      (group) => group.cards,
    );
    // 封面图取门店配置；没有图片时卡片用规则系统色块兜底。
    return cards.map((card) => ({
      ...card,
      cover: (card.storeId && storeMedia[card.storeId]?.cover) || "",
    }));
  },
  storeNames(): Map<string, string> {
    return new Map(
      this.data.branches.map((branch) => [branch.id, branch.name]),
    );
  },
  rebuildFeed() {
    const feed = buildFeed({
      sessionCards: this.sessionCards(),
      actives: this.data.actives,
      storeNames: this.storeNames(),
      branch: this.data.branch,
      dateTab: this.data.dateTab,
      kind: this.data.kind,
    });
    this.setData({
      feed,
      feedTotal: feed.reduce((sum, group) => sum + group.cards.length, 0),
    });
  },
  load(append: boolean, retry = 0): Promise<void> {
    let stale = false;
    const task = this.run(async () => {
      const sessionSnapshot = snapshotSession();
      const sessionEpoch = this.sessionEpoch;
      const d = this.data;
      // TRPG takes an exclusive dateTo; actives take an inclusive one.
      const filters = dateTabFilters(d.dateTab);
      const [sessionResult, activeResult] = await Promise.allSettled([
        graphql(SessionsDocument, {
          filters: {
            storeId: d.branch || undefined,
            dateFrom: filters.trpg.dateFrom,
            dateTo: filters.trpg.dateTo,
            rule: d.queryRule || undefined,
            tag: d.queryTag || undefined,
            available: d.queryAvailable,
            offset: append ? d.sessions.length : 0,
          },
        }),
        d.kind !== "trpg" && (!append || this.data.activesHasMore)
          ? graphql(ActivesDocument, {
              input: {
                storeId: d.branch || undefined,
                kind:
                  d.kind === "board" || d.kind === "mahjong"
                    ? d.kind
                    : undefined,
                dateFrom: filters.actives.dateFrom,
                dateTo: filters.actives.dateTo,
                pagination: {
                  offset: append ? this.activesOffset : 0,
                  limit: 30,
                },
              },
            })
          : Promise.resolve(null),
      ]);
      const sessionValue =
        sessionResult.status === "fulfilled" ? sessionResult.value : null;
      const activeValue =
        activeResult.status === "fulfilled" ? activeResult.value : null;
      // 跑团或桌游任一侧失败都不该打挂整个首页；两边都失败才算错误。
      if (!sessionValue && !activeValue) {
        const phase = sessionPhase(sessionSnapshot);
        if (sessionEpoch !== this.sessionEpoch || phase === "changed") {
          // Both requests were rejected because the account changed in flight.
          stale = true;
          return;
        }
        if (phase === "unavailable")
          throw new Error(SESSION_UNAVAILABLE_MESSAGE);
        throw new Error("加载失败，请稍后重试");
      }
      const sessions = [
        ...(append ? d.sessions : []),
        ...(sessionValue?.trpgSessions.items ?? []),
      ];
      const actives = activeValue
        ? append
          ? [...d.actives, ...activeValue.actives.items]
          : activeValue.actives.items
        : (d.actives as ActivesQuery["actives"]["items"]);
      const nextActivesOffset = activeValue
        ? (append ? this.activesOffset : 0) + activeValue.actives.items.length
        : this.activesOffset;
      // 规则下拉：从已加载场次里去重，按名称排序（"全部规则" 固定第一项）
      const ruleLabels = ["全部规则"];
      for (const s of sessions) {
        const value = s.gameSystem.trim();
        if (value && !ruleLabels.includes(value)) ruleLabels.push(value);
      }
      ruleLabels.sort((a, b) => {
        if (a === "全部规则") return -1;
        if (b === "全部规则") return 1;
        return a.localeCompare(b, "zh-Hans-CN");
      });
      const branches: Branch[] = (sessionValue?.trpgStores ?? []).map((s) => ({
        id: s.id,
        name: s.name,
        address: s.address,
        upcoming: s.upcoming,
        art:
          storeMedia[s.id]?.art ||
          (s.name.includes("街道口")
            ? "jiedaokou"
            : s.name.includes("光谷")
              ? "guangguli"
              : ""),
        cover: storeMedia[s.id]?.cover || "",
      }));
      if (this.disposed) return;
      const phase = sessionPhase(sessionSnapshot);
      if (sessionEpoch !== this.sessionEpoch || phase === "changed") {
        stale = true;
        return;
      }
      if (phase === "unavailable") throw new Error(SESSION_UNAVAILABLE_MESSAGE);
      // Only commit the pagination position after every session/storage check
      // passed, so a discarded response never advances activesOffset.
      this.activesOffset = nextActivesOffset;
      this.setData({
        sessions,
        actives,
        ruleLabels,
        hasMore: sessionValue?.trpgSessions.hasMore ?? false,
        activesHasMore: activeValue?.actives.pageInfo.hasMore ?? false,
        branches,
        storeLabels: ["全部门店", ...branches.map((s) => s.name)],
        storeIndex: Math.max(
          0,
          branches.findIndex((s) => s.id === this.data.branch) + 1,
        ),
        storeLabel:
          branches.find((s) => s.id === this.data.branch)?.name ?? "全部门店",
      });
      this.feedSessionVersion = sessionSnapshot.version;
      this.rebuildFeed();
    });
    return task.then(async () => {
      // The session changed while a request was in flight (its result was
      // discarded). Retry once for the new account after run() releases busy;
      // a bounded retry avoids an endless loop if the identity keeps changing.
      if (stale && !this.disposed && retry < STALE_RELOAD_LIMIT)
        await this.load(false, retry + 1);
    });
  },
  refresh() {
    return this.load(false);
  },
  selectKind(
    e: WechatMiniprogram.TouchEvent<object, object, { key?: KindKey }>,
  ) {
    const kind = e.currentTarget.dataset.key ?? "";
    if (kind === this.data.kind) return;
    // Switching while a load is in flight would be dropped by run(), leaving
    // the selected tab out of sync with the rendered list (P2-05).
    if (this.data.busy) return;
    // 筛选面板只属于跑团；切到桌游/日麻时收起，避免回来还停在筛选态。
    this.setData({ kind, filtersOpen: false, actives: [] });
    this.activesOffset = 0;
    this.load(false);
  },
  toggleFilters() {
    this.setData({ filtersOpen: !this.data.filtersOpen });
  },
  selectStore(e: WechatMiniprogram.PickerChange) {
    if (this.data.busy) return;
    const index = Number(e.detail.value);
    const branch = index > 0 ? (this.data.branches[index - 1]?.id ?? "") : "";
    this.setData({
      branch,
      storeIndex: index,
      storeLabel:
        index > 0
          ? (this.data.branches[index - 1]?.name ?? "全部门店")
          : "全部门店",
      sessions: [],
      actives: [],
    });
    this.activesOffset = 0;
    this.load(false);
  },
  selectDateTab(
    e: WechatMiniprogram.TouchEvent<object, object, { key?: DateTabKey }>,
  ) {
    if (this.data.busy) return;
    const tab = e.currentTarget.dataset.key ?? "";
    if (tab === this.data.dateTab) return;
    this.setData({ dateTab: tab, sessions: [], actives: [] });
    this.activesOffset = 0;
    this.load(false);
  },
  selectRule(e: WechatMiniprogram.PickerChange) {
    const index = Number(e.detail.value);
    const label = this.data.ruleLabels[index] ?? "全部规则";
    this.setData({ rule: label === "全部规则" ? "" : label });
  },
  inputTag(e: WechatMiniprogram.Input) {
    this.setData({ tag: e.detail.value });
  },
  toggleAvailable() {
    this.setData({ available: !this.data.available });
  },
  search() {
    if (this.data.busy) return;
    this.setData({
      queryRule: this.data.rule.trim(),
      queryTag: this.data.tag.trim(),
      queryAvailable: this.data.available,
      filtersOpen: false,
    });
    this.load(false);
  },
  clearFilters() {
    if (this.data.busy) return;
    this.setData({
      rule: "",
      tag: "",
      available: false,
      dateTab: "",
      queryFrom: "",
      queryTo: "",
      queryRule: "",
      queryTag: "",
      queryAvailable: false,
      sessions: [],
    });
    this.load(false);
  },
  openCard(
    e: WechatMiniprogram.TouchEvent<
      object,
      object,
      { id: string; kind?: string }
    >,
  ) {
    const { id, kind } = e.currentTarget.dataset;
    wx.navigateTo({
      url:
        kind === "board" || kind === "mahjong"
          ? `/pages/active/index?id=${encodeURIComponent(id)}`
          : `/pages/session/index?id=${encodeURIComponent(id)}`,
    });
  },
  openGames() {
    wx.navigateTo({
      url: `/pages/games/index?storeId=${encodeURIComponent(this.data.branch)}`,
    });
  },
  createActive() {
    wx.navigateTo({ url: "/pages/active-edit/index" });
  },
  onShareAppMessage() {
    return {
      title: "骰子奇兵 · 跑团与桌游约局",
      path: "/pages/sessions/index",
    };
  },
});
