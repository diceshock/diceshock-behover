import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authorizeSubscriptionChannel } from "@/server/apis/graphqlStream";
import { createDatabase } from "../trpg/database";

let fixture: ReturnType<typeof createDatabase>;

beforeEach(() => {
  fixture = createDatabase();
  fixture.sqlite.exec(
    `INSERT INTO table_occupancy(id,table_id,status) VALUES ('order1','ta','active');`,
  );
});

afterEach(() => fixture.sqlite.close());

describe("SSE subscription channel authorization", () => {
  it("only lets a user subscribe to their own notification channel", async () => {
    expect(
      await authorizeSubscriptionChannel(
        fixture.d1,
        { id: "p1", role: "authenticated" },
        "notificationReceived",
        { userId: "p1" },
      ),
    ).toBe(true);
    expect(
      await authorizeSubscriptionChannel(
        fixture.d1,
        { id: "p1", role: "authenticated" },
        "notificationReceived",
        { userId: "p2" },
      ),
    ).toBe(false);
  });

  it("requires staff for order channels and enforces table/store scope", async () => {
    const staff = { id: "staff", role: "staff" as const };
    expect(
      await authorizeSubscriptionChannel(
        fixture.d1,
        staff,
        "orderStatusChanged",
        { orderId: "order1" },
      ),
    ).toBe(true);
    expect(
      await authorizeSubscriptionChannel(
        fixture.d1,
        { id: "p1", role: "authenticated" },
        "orderStatusChanged",
        { orderId: "order1" },
      ),
    ).toBe(false);
    expect(
      await authorizeSubscriptionChannel(
        fixture.d1,
        staff,
        "orderStatusChanged",
        { orderId: "order1", storeId: "b" },
      ),
    ).toBe(false);
    expect(
      await authorizeSubscriptionChannel(
        fixture.d1,
        staff,
        "orderStatusChanged",
        { orderId: "order1", storeId: "a" },
      ),
    ).toBe(true);
    expect(
      await authorizeSubscriptionChannel(
        fixture.d1,
        staff,
        "orderStatusChanged",
        { orderId: "order1", tableId: "tb" },
      ),
    ).toBe(false);
  });
});
