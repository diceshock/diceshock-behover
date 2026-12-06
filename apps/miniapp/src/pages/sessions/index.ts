import { storeMedia } from "../../config";
import {
  type SessionFieldsFragment,
  SessionsDocument,
  type SessionsQuery,
} from "../../graphql/__generated__/operations";
import { graphql } from "../../services/client";
import { type BoardGroup, recruitmentBoard } from "../../utils/board";
import { definePage } from "../../utils/page";

type Branch = SessionsQuery["trpgStores"][number] & {
  art: string;
  cover: string;
};

type DateTabKey = "" | "today" | "tomorrow" | "weekend";

const DAY_MS = 86400000;
const TZ_OFFSET_MS = 8 * 3600000;

/** Calendar date (YYYY-MM-DD) in the store timezone, offset by whole days. */
function localDate(offsetDays = 0): string {
  return new Date(Date.now() + TZ_OFFSET_MS + offsetDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** Weekday in the store timezone: 0 = Sunday … 6 = Saturday. */
function localWeekday(): number {
  return new Date(Date.now() + TZ_OFFSET_MS).getUTCDay();
}

/** Exclusive upper bound (`dateTo`) for the selected quick tab. */
function dateTabRange(tab: DateTabKey): { from: string; to: string } {
  if (tab === "today") return { from: localDate(0), to: localDate(1) };
  if (tab === "tomorrow") return { from: localDate(1), to: localDate(2) };
  if (tab === "weekend") {
    const weekday = localWeekday();
    // Sat/Sun -> this weekend; Mon–Fri -> the coming Saturday and Sunday.
    const from = weekday === 0 || weekday === 6 ? 0 : 6 - weekday;
    const to = weekday === 0 ? 1 : from + 2;
    return { from: localDate(from), to: localDate(to) };
  }
  return { from: "", to: "" };
}

definePage({
  data: {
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
    sessions: [] as SessionFieldsFragment[],
    board: [] as BoardGroup[],
    hasMore: false,
  },
  onShow() {
    this.load(false);
  },
  onPullDownRefresh() {
    this.load(false).finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (this.data.hasMore) this.load(true);
  },
  load(append: boolean) {
    return this.run(async () => {
      const d = this.data;
      const result = await graphql(SessionsDocument, {
        filters: {
          storeId: d.branch || undefined,
          dateFrom: d.queryFrom || undefined,
          dateTo: d.queryTo || undefined,
          rule: d.queryRule || undefined,
          tag: d.queryTag || undefined,
          available: d.queryAvailable,
          offset: append ? d.sessions.length : 0,
        },
      });
      const sessions = [
        ...(append ? d.sessions : []),
        ...result.trpgSessions.items,
      ];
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
      const branches = result.trpgStores.map((s) => ({
        ...s,
        art:
          storeMedia[s.id]?.art ||
          (s.name.includes("街道口")
            ? "jiedaokou"
            : s.name.includes("光谷")
              ? "guangguli"
              : ""),
        cover: storeMedia[s.id]?.cover || "",
      }));
      // 封面图取门店配置；没有图片时卡片用规则系统色块兜底。
      const board = recruitmentBoard(sessions).map((day) => ({
        ...day,
        cards: day.cards.map((card) => ({
          ...card,
          cover: (card.storeId && storeMedia[card.storeId]?.cover) || "",
        })),
      }));
      if (!this.disposed)
        this.setData({
          sessions,
          ruleLabels,
          board,
          hasMore: result.trpgSessions.hasMore,
          branches,
          storeLabels: ["全部门店", ...branches.map((s) => s.name)],
          storeIndex: Math.max(
            0,
            branches.findIndex((s) => s.id === this.data.branch) + 1,
          ),
          storeLabel:
            branches.find((s) => s.id === this.data.branch)?.name ?? "全部门店",
        });
    });
  },
  refresh() {
    return this.load(false);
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
      board: [],
    });
    this.load(false);
  },
  selectDateTab(
    e: WechatMiniprogram.TouchEvent<object, object, { key?: DateTabKey }>,
  ) {
    if (this.data.busy) return;
    const tab = e.currentTarget.dataset.key ?? "";
    if (tab === this.data.dateTab) return;
    const range = dateTabRange(tab);
    this.setData({
      dateTab: tab,
      queryFrom: range.from,
      queryTo: range.to,
      sessions: [],
      board: [],
    });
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
      board: [],
    });
    this.load(false);
  },
  open(e: WechatMiniprogram.TouchEvent<object, object, { id: string }>) {
    wx.navigateTo({
      url: `/pages/session/index?id=${encodeURIComponent(e.currentTarget.dataset.id)}`,
    });
  },
  onShareAppMessage() {
    return { title: "骰子奇兵 · 跑团场次", path: "/pages/sessions/index" };
  },
});
