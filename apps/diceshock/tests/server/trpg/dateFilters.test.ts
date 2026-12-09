/**
 * TRPG session date filters: `dateTo` is an exclusive upper bound, and a
 * session that runs past midnight belongs to the day it ends (P1-01).
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { operator } from "@/server/services/trpg/access";
import { listSessions } from "@/server/services/trpg/queries";
import { createDatabase } from "./database";

const DAY = 86400000;

let fixture: ReturnType<typeof createDatabase>;
beforeEach(() => {
  fixture = createDatabase();
});
afterEach(() => fixture.sqlite.close());

function localDay(offsetDays = 0): string {
  return new Date(Date.now() + 8 * 3600000 + offsetDays * DAY)
    .toISOString()
    .slice(0, 10);
}

function offsetToSaturday(): number {
  const weekday = new Date(`${localDay(0)}T00:00:00Z`).getUTCDay();
  return weekday === 6 ? 0 : (6 - weekday + 7) % 7;
}

function session(id: string, date: string, time: string, minutes = 120) {
  const startsAt = Date.parse(`${date}T${time}:00+08:00`);
  fixture.sqlite
    .prepare(
      `INSERT INTO trpg_sessions(id,store_id,host_id,table_id,title,description,module_name,game_system,status,starts_at,deadline,duration_minutes,fee_cents,capacity,minimum,created_at,updated_at)
       VALUES (?, 'a', 'host', 'ta', ?, 'description', 'module', 'COC', 'published', ?, ?, ?, 100, 6, 2, 0, 0)`,
    )
    .run(id, id, startsAt, startsAt - 3600000, minutes);
}

async function ids(input: { dateFrom: string; dateTo: string }) {
  const staff = await operator(fixture.db, "staff");
  const result = await listSessions(fixture.db, { offset: 0, ...input }, staff);
  return result.items.map((item) => item.id);
}

it("keeps today and tomorrow sessions inside their exclusive upper bounds", async () => {
  session("today", localDay(0), "14:00");
  session("tomorrow", localDay(1), "14:00");
  session("day-after", localDay(2), "00:00");
  // Starts yesterday 23:30 and ends today 01:30, so it belongs to today.
  session("overnight", localDay(-1), "23:30");

  expect(await ids({ dateFrom: localDay(0), dateTo: localDay(1) })).toEqual([
    "overnight",
    "today",
  ]);
  expect(await ids({ dateFrom: localDay(1), dateTo: localDay(2) })).toEqual([
    "tomorrow",
  ]);
  expect(await ids({ dateFrom: localDay(2), dateTo: localDay(3) })).toEqual([
    "day-after",
  ]);
});

it("includes both weekend days and excludes Monday", async () => {
  const saturdayOffset = offsetToSaturday();
  session("saturday", localDay(saturdayOffset), "14:00");
  session("sunday", localDay(saturdayOffset + 1), "14:00");
  session("monday", localDay(saturdayOffset + 2), "00:00");

  expect(
    await ids({
      dateFrom: localDay(saturdayOffset),
      dateTo: localDay(saturdayOffset + 2),
    }),
  ).toEqual(["saturday", "sunday"]);
});

it("a Sunday-evening session running past midnight stays in the weekend window", async () => {
  const saturdayOffset = offsetToSaturday();
  // Starts Sunday 23:30 and ends Monday 01:30; the weekend window must still
  // contain it because its end overlaps Sunday.
  session("sunday-late", localDay(saturdayOffset + 1), "23:30", 120);

  expect(
    await ids({
      dateFrom: localDay(saturdayOffset),
      dateTo: localDay(saturdayOffset + 2),
    }),
  ).toEqual(["sunday-late"]);
});
