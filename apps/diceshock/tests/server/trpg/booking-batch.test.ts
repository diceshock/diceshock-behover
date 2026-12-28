import { afterEach, beforeEach, expect, it } from "vitest";
import { executeGraphQL, type GraphQLContext } from "@/server/apis/wechat/graphql";
import { SessionsDocument } from "../../../../miniapp/src/graphql/__generated__/operations";
import { createDatabase } from "./database";

let f: ReturnType<typeof createDatabase>;
beforeEach(() => {
  f = createDatabase();
});
afterEach(() => f.sqlite.close());

function ctx(userId: string | null): GraphQLContext {
  const role = userId ? "authenticated" : "public";
  return {
    db: f.db,
    userId,
    openId: "",
    auth: { role, userId },
    role,
    preferredStoreId: null,
    env: { DB: f.d1 },
  } as unknown as GraphQLContext;
}

function addSession(id: string) {
  f.sqlite
    .prepare(
      `INSERT INTO trpg_sessions
       (id, host_id, title, description, module_name, game_system, status,
        duration_minutes, fee_cents, capacity, minimum, created_at, updated_at)
       VALUES (?, 'host', ?, '', '', 'COC', 'published', 240, 0, 6, 1, 1, 1)`,
    )
    .run(id, `场次 ${id}`);
}

function addBooking(
  id: string,
  sessionId: string,
  userId: string,
  status: string,
  createdAt: number,
) {
  f.sqlite
    .prepare(
      "INSERT INTO trpg_registrations(id,session_id,user_id,status,created_at) VALUES (?,?,?,?,?)",
    )
    .run(id, sessionId, userId, status, createdAt);
}

function countPrepares() {
  const d1 = f.d1 as unknown as { prepare: (query: string) => unknown };
  const original = d1.prepare.bind(d1);
  let count = 0;
  d1.prepare = (query: string) => {
    count += 1;
    return original(query);
  };
  return () => count;
}

async function listSessions(userId: string | null) {
  return executeGraphQL(SessionsDocument.toString(), {}, ctx(userId));
}

type SessionsData = {
  trpgSessions: {
    items: Array<{ id: string; booking: { status: string } | null }>;
  };
};

it("a full first page of 30 sessions batches my booking lookup instead of querying per session", async () => {
  for (let i = 0; i < 30; i += 1) addSession(`batch-${i}`);
  const statuses = ["confirmed", "pending", "interested"];
  for (let i = 0; i < 30; i += 1) {
    addBooking(`book-${i}`, `batch-${i}`, "p1", statuses[i % 3], 1000 + i);
  }
  const readCount = countPrepares();

  const result = await listSessions("p1");

  expect(result.errors).toBeUndefined();
  const items = (result.data as SessionsData).trpgSessions.items;
  expect(items).toHaveLength(30);
  for (let i = 0; i < 30; i += 1) {
    const item = items.find((row) => row.id === `batch-${i}`);
    expect(item?.booking?.status).toBe(statuses[i % 3]);
  }
  // Per-session booking would be ~90 queries (actor + booking per item). The
  // batched request should only add a single booking query and one cached actor
  // lookup on top of the list itself.
  expect(readCount()).toBeLessThan(15);
});

it("keeps active registrations ahead of withdrawn rows for the same session", async () => {
  addSession("s1");
  // Withdrawn row is newer; the active interested row must still win.
  addBooking("withdrawn", "s1", "p1", "withdrawn", 2000);
  addBooking("interested", "s1", "p1", "interested", 1000);

  const result = await listSessions("p1");
  expect(result.errors).toBeUndefined();
  const items = (result.data as SessionsData).trpgSessions.items;
  expect(items.find((row) => row.id === "s1")?.booking).toEqual({
    status: "interested",
  });
});

it("keeps booking data isolated per user and returns null for guests", async () => {
  addSession("s1");
  addSession("s2");
  addBooking("b1", "s1", "p1", "interested", 1000);
  addBooking("b2", "s2", "p2", "confirmed", 1000);

  const p1 = await listSessions("p1");
  const p2 = await listSessions("p2");
  const guest = await listSessions(null);
  expect(p1.errors).toBeUndefined();
  expect(p2.errors).toBeUndefined();
  expect(guest.errors).toBeUndefined();
  const p1Items = (p1.data as SessionsData).trpgSessions.items;
  const p2Items = (p2.data as SessionsData).trpgSessions.items;
  const guestItems = (guest.data as SessionsData).trpgSessions.items;
  expect(p1Items.map((row) => row.booking?.status ?? null)).toEqual([
    "interested",
    null,
  ]);
  expect(p2Items.map((row) => row.booking?.status ?? null)).toEqual([
    null,
    "confirmed",
  ]);
  expect(guestItems.map((row) => row.booking)).toEqual([null, null]);
});

it("still rejects a disabled account when the booking field is batched", async () => {
  addSession("s1");
  addBooking("b1", "s1", "p1", "interested", 1000);
  f.sqlite.exec("UPDATE user SET disabled=1 WHERE id='p1'");

  const result = await listSessions("p1");

  expect(result.errors?.length).toBeGreaterThan(0);
  expect(result.errors?.join(" ")).toContain("请重新登录");
});
