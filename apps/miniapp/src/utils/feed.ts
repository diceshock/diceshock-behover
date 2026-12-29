import type { ActivesQuery } from "../graphql/__generated__/operations";
import { mediaUrl } from "../services/client";
import type { BoardCard } from "./board";

export type FeedStatusKind = "open" | "hot" | "done" | "closed" | "tbd";

export interface FeedCard {
  kind: "trpg" | "board" | "mahjong";
  id: string;
  title: string;
  timeLabel: string;
  branchLabel: string;
  gameSystem: string;
  typeLabel: string;
  feeLabel: string;
  seatLabel: string;
  seatPercent: number;
  statusLabel: string;
  statusKind: FeedStatusKind;
  systemShort: string;
  cover: string;
}

export interface FeedGroup {
  id: string;
  label: string;
  cards: FeedCard[];
}

export type ActiveItem = ActivesQuery["actives"]["items"][number];

const DAY_MS = 86400000;
const TZ_OFFSET_MS = 8 * 3600000;

/** Calendar date (YYYY-MM-DD) in the store timezone, offset by whole days. */
export function localDate(offsetDays = 0): string {
  return new Date(Date.now() + TZ_OFFSET_MS + offsetDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** Weekday in the store timezone: 0 = Sunday … 6 = Saturday. */
export function localWeekday(): number {
  return new Date(Date.now() + TZ_OFFSET_MS).getUTCDay();
}

/** Exclusive upper bound (`dateTo`) for the selected quick tab. */
export function dateTabRange(tab: string): { from: string; to: string } {
  if (tab === "today") return { from: localDate(0), to: localDate(1) };
  if (tab === "tomorrow") return { from: localDate(1), to: localDate(2) };
  if (tab === "weekend") {
    const weekday = localWeekday();
    const from = weekday === 0 || weekday === 6 ? 0 : 6 - weekday;
    const to = weekday === 0 ? 1 : from + 2;
    return { from: localDate(from), to: localDate(to) };
  }
  return { from: "", to: "" };
}

/** Previous calendar day (store timezone) for an inclusive date bound. */
function previousDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * Per-API date bounds for a quick tab. TRPG sessions treat `dateTo` as an
 * exclusive upper bound (P1-01), while board/mahjong actives treat it as an
 * inclusive calendar date; sending one date to both dropped the tab's last
 * day from one list.
 */
export function dateTabFilters(tab: string): {
  trpg: { dateFrom?: string; dateTo?: string };
  actives: { dateFrom?: string; dateTo?: string };
} {
  const range = dateTabRange(tab);
  if (!range.from) return { trpg: {}, actives: {} };
  return {
    trpg: { dateFrom: range.from, dateTo: range.to },
    actives: { dateFrom: range.from, dateTo: previousDate(range.to) },
  };
}

/** "12 月 13 日 · 周日" */
export function dateLabel(date: string): string {
  // Treat the calendar date as UTC so +08:00 parsing cannot shift the weekday.
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8, 10))} 日 · 周${"日一二三四五六"[weekday]}`;
}

function groupFor(groups: Map<string, FeedGroup>, date: string): FeedGroup {
  let group = groups.get(date);
  if (!group) {
    group = {
      id: date,
      label: date === "pending" ? "时间待定" : dateLabel(date),
      cards: [],
    };
    groups.set(date, group);
  }
  return group;
}

function activeCard(
  active: ActiveItem,
  storeName: string,
  today: string,
): FeedCard {
  // Watchers do not take a seat; the server counts only non-watching
  // registrations against capacity, so the card must do the same (P2-06).
  const registered = active.registrations.filter((r) => !r.isWatching).length;
  const full = registered >= active.maxPlayers;
  const remaining = Math.max(0, active.maxPlayers - registered);
  const expired = active.date < today;
  const isMahjong = active.kind === "mahjong";
  const gameName = active.boardGame?.schName ?? "";
  const statusKind: FeedStatusKind =
    expired || full ? "closed" : remaining <= 2 ? "hot" : "open";
  return {
    kind: isMahjong ? "mahjong" : "board",
    id: active.id,
    title: active.title,
    timeLabel: active.time ?? "时间待定",
    branchLabel: storeName,
    gameSystem: isMahjong
      ? `日麻 · ${active.format ?? "东风"}`
      : gameName || "桌游",
    typeLabel: `${registered} / ${active.maxPlayers} 人`,
    feeLabel: "",
    seatLabel: full ? "已满" : expired ? "已结束" : `还差 ${remaining} 人`,
    seatPercent:
      active.maxPlayers > 0
        ? Math.min(100, Math.round((registered / active.maxPlayers) * 100))
        : 0,
    statusLabel: expired ? "已结束" : full ? "已满" : "招募中",
    statusKind,
    systemShort: isMahjong ? "日麻" : gameName ? gameName.slice(0, 2) : "桌游",
    cover: mediaUrl(active.boardGame?.coverUrl),
  };
}

/** Drop a cover that failed to load so the card falls back to its text mark. */
export function clearFeedCover(
  feed: FeedGroup[],
  id: string,
  cover?: string,
): FeedGroup[] {
  let changed = false;
  const next = feed.map((group) => ({
    ...group,
    cards: group.cards.map((card) => {
      if (
        card.id !== id ||
        !card.cover ||
        (cover !== undefined && card.cover !== cover)
      )
        return card;
      changed = true;
      return { ...card, cover: "" };
    }),
  }));
  return changed ? next : feed;
}

/** Key a failed cover by both card and URL so a new URL can retry. */
export function feedCoverFailureKey(id: string, cover: string): string {
  return `${id}\u0000${cover}`;
}

/** Re-apply cover failures recorded during the current list load. */
export function applyFeedCoverFailures(
  feed: FeedGroup[],
  failures: ReadonlySet<string>,
): FeedGroup[] {
  let changed = false;
  const next = feed.map((group) => {
    let groupChanged = false;
    const cards = group.cards.map((card) => {
      if (
        !card.cover ||
        !failures.has(feedCoverFailureKey(card.id, card.cover))
      )
        return card;
      changed = true;
      groupChanged = true;
      return { ...card, cover: "" };
    });
    return groupChanged ? { ...group, cards } : group;
  });
  return changed ? next : feed;
}

/** Merge TRPG sessions and board-game actives into one date-grouped feed. */
export function buildFeed(options: {
  sessionCards: BoardCard[];
  actives: ActiveItem[];
  storeNames: Map<string, string>;
  branch: string;
  dateTab: string;
  kind: string;
}): FeedGroup[] {
  const groups = new Map<string, FeedGroup>();
  const today = localDate(0);
  const range = dateTabRange(options.dateTab);
  const inRange = (date: string): boolean =>
    !range.from || (date >= range.from && (!range.to || date < range.to));
  const showTrpg = options.kind === "" || options.kind === "trpg";
  const showActives =
    options.kind === "" ||
    options.kind === "board" ||
    options.kind === "mahjong";

  if (showTrpg) {
    for (const card of options.sessionCards) {
      const date = card.startsAt
        ? new Date(new Date(card.startsAt).getTime() + TZ_OFFSET_MS)
            .toISOString()
            .slice(0, 10)
        : "pending";
      groupFor(groups, date).cards.push({
        kind: "trpg",
        id: card.id,
        title: card.title,
        timeLabel: card.timeLabel,
        branchLabel: card.branchLabel,
        gameSystem: card.gameSystem,
        typeLabel: card.typeLabel,
        feeLabel: card.feeLabel,
        seatLabel: card.seatLabel,
        seatPercent: card.seatPercent,
        statusLabel: card.statusLabel,
        statusKind: card.statusKind,
        systemShort: card.systemShort,
        cover: card.cover,
      });
    }
  }

  if (showActives) {
    for (const active of options.actives) {
      if (options.kind === "board" && active.kind !== "board") continue;
      if (options.kind === "mahjong" && active.kind !== "mahjong") continue;
      if (options.branch && active.storeId !== options.branch) continue;
      if (range.from && !inRange(active.date)) continue;
      groupFor(groups, active.date).cards.push(
        activeCard(
          active,
          options.storeNames.get(active.storeId ?? "") ?? "",
          today,
        ),
      );
    }
  }

  const feed = [...groups.values()];
  for (const group of feed) {
    group.cards.sort((a, b) => (a.timeLabel > b.timeLabel ? 1 : -1));
  }
  return feed.sort((a, b) =>
    a.id === "pending" ? 1 : b.id === "pending" ? -1 : a.id.localeCompare(b.id),
  );
}
