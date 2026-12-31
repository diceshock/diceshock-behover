import type { SessionFieldsFragment } from "../graphql/__generated__/operations";
import {
  localTime,
  type SessionRow,
  type SessionView,
  sessionView,
} from "./session";

export type BoardStatusKind = "open" | "hot" | "done" | "closed" | "tbd";

export type BoardCard = SessionView<SessionFieldsFragment> & {
  branchLabel: string;
  typeLabel: string;
  feeLabel: string;
  timeLabel: string;
  seatLabel: string;
  countLabel: string;
  systemShort: string;
  statusLabel: string;
  statusKind: BoardStatusKind;
  seatPercent: number;
  cover: string;
};

export interface BoardGroup {
  id: string;
  label: string;
  cards: BoardCard[];
}

function recruitmentStatus(row: SessionFieldsFragment): {
  label: string;
  kind: BoardStatusKind;
} {
  if (row.status === "cancelled") return { label: "已取消", kind: "closed" };
  if (row.status === "completed") return { label: "已结团", kind: "closed" };
  if (!row.startsAt) return { label: "时间待定", kind: "tbd" };
  if (!row.registrationOpen) return { label: "报名截止", kind: "closed" };
  if (row.confirmedCount >= row.minimum)
    return { label: "已成团", kind: "done" };
  const shortfall = row.minimum - row.confirmedCount;
  if (shortfall <= 2) {
    return { label: `还差 ${shortfall} 人成团`, kind: "hot" };
  }
  return { label: "招募中", kind: "open" };
}

export function recruitmentBoard(rows: SessionRow[]): BoardGroup[] {
  const groups = new Map<string, BoardGroup>();
  for (const row of rows) {
    const s = sessionView(row);
    const date = row.startsAt
      ? localTime(row.startsAt).slice(0, 10)
      : "pending";
    let group = groups.get(date);
    if (!group) {
      const d = date === "pending" ? null : new Date(`${date}T00:00:00+08:00`);
      group = {
        id: date,
        label: d
          ? `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8, 10))} 日 · 周${"日一二三四五六"[new Date(d.getTime() + 28800000).getUTCDay()]}`
          : "时间待定",
        cards: [],
      };
      groups.set(date, group);
    }
    const end = row.startsAt
      ? localTime(
          new Date(
            Date.parse(row.startsAt) + row.durationMinutes * 60000,
          ).toISOString(),
        )
      : "";
    const status = recruitmentStatus(row);
    group.cards.push({
      ...s,
      branchLabel: row.storeName,
      typeLabel: s.typeText,
      feeLabel: s.feeText,
      timeLabel: row.startsAt
        ? `${s.timeText.slice(11)}–${end.slice(0, 10) !== date ? "次日 " : ""}${end.slice(11)}`
        : (row.timeHint ?? ""),
      seatLabel: row.startsAt
        ? `余 ${row.remaining} 位`
        : row.interestedCount > 0
          ? `已有 ${row.interestedCount} 人登记意向`
          : "开放意向登记",
      countLabel: row.startsAt ? s.progressText : "时间确定后优先确认",
      systemShort: (row.gameSystem || "TRPG").slice(0, 4),
      statusLabel: status.label,
      statusKind: status.kind,
      seatPercent:
        row.capacity > 0
          ? Math.min(100, Math.round((row.confirmedCount / row.capacity) * 100))
          : 0,
      cover: "",
    });
  }
  return [...groups.values()].sort((a, b) =>
    a.id === "pending" ? 1 : b.id === "pending" ? -1 : a.id.localeCompare(b.id),
  );
}
