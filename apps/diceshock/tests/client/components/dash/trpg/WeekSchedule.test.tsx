import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { WeekSchedule } from "@/client/components/dash/trpg/WeekSchedule";
import type { TrpgSessionFieldsFragment } from "@/client/graphql/__generated__/trpg";
import { I18nProvider } from "@/client/providers/I18nProvider";
import { setTranslations } from "@/shared/i18n";
import { loadLocale } from "@/shared/i18n/loader";

const baseSession: TrpgSessionFieldsFragment = {
  id: "session-1",
  storeId: "store-1",
  storeName: "光谷天地店",
  address: null,
  tableId: "table-1",
  tableName: "跑团包间 1",
  hostName: "验收主持",
  title: "验收已排期跑团",
  description: "",
  moduleName: "",
  gameSystem: "COC",
  status: "published",
  startsAt: "2026-12-28T11:00:00.000Z",
  deadline: null,
  priorityUntil: null,
  durationMinutes: 240,
  sessionType: "test",
  feeCents: 0,
  capacity: 6,
  minimum: 4,
  timeHint: "",
  tags: [],
  revision: 1,
  reason: null,
  confirmedCount: 1,
  interestedCount: 2,
  pendingCount: 1,
  remaining: 4,
  canReview: true,
  canEdit: false,
  registrationOpen: true,
};

function session(
  overrides: Partial<TrpgSessionFieldsFragment>,
): TrpgSessionFieldsFragment {
  return { ...baseSession, ...overrides };
}

function renderSchedule(sessions: TrpgSessionFieldsFragment[]) {
  return renderToString(
    createElement(I18nProvider, {
      locale: "zh_Hans",
      children: createElement(WeekSchedule, {
        start: "2026-12-28",
        sessions,
        incomplete: false,
        onSelect: () => {},
      }),
    }),
  );
}

function visibleText(html: string) {
  return html.replace(/<[^>]+>/g, "");
}

describe("WeekSchedule recruitment counts", () => {
  beforeAll(async () => {
    setTranslations("zh_Hans", await loadLocale("zh_Hans"));
  });

  it.each([
    { pending: 1, interested: 2 },
    { pending: 0, interested: 2 },
    { pending: 1, interested: 0 },
    { pending: 0, interested: 0 },
  ])(
    "shows pending=$pending and interested=$interested independently",
    ({ pending, interested }) => {
      const html = renderSchedule([
        session({
          pendingCount: pending,
          interestedCount: interested,
        }),
      ]);
      const text = visibleText(html);

      expect(text.includes("待审核报名：1")).toBe(pending > 0);
      expect(text.includes("意向报名：2")).toBe(interested > 0);
    },
  );

  it("keeps long titles, same-day cards and cross-day sessions visible", () => {
    const longTitle =
      "验收超长标题用于确认周排期卡片能够正常换行且不会挤压相邻场次";
    const html = renderSchedule([
      session({ id: "long-a", title: longTitle }),
      session({ id: "same-day", title: "同一天第二场" }),
      session({
        id: "cross-day",
        title: "跨日团",
        startsAt: "2026-12-29T15:30:00.000Z",
      }),
    ]);

    expect(html).toContain(longTitle);
    expect(html).toContain("同一天第二场");
    expect(html.match(/跨日团/g)).toHaveLength(2);
  });
});
