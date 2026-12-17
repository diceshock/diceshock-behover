import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeSubscriptionChannel,
  withConnectionLifetime,
} from "@/server/apis/graphqlStream";
import { createDatabase } from "../trpg/database";
import { resolveSubscriptionChannel } from "@/server/utils/subscriptionChannels";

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

  it("uses identical order channel names for SSE, resolver and publisher", () => {
    expect(
      resolveSubscriptionChannel("orderStatusChanged", { orderId: "o1" }),
    ).toBe("order:o1");
    expect(
      resolveSubscriptionChannel("orderStatusChanged", { tableId: "t1" }),
    ).toBe("order-table:t1");
    expect(
      resolveSubscriptionChannel("orderStatusChanged", { storeId: "s1" }),
    ).toBe("order-store:s1");
    expect(resolveSubscriptionChannel("orderStatusChanged", {})).toBe(
      "order:all",
    );
  });
});

describe("SSE lifetime", () => {
  it("emits a rotate event before closing at five minutes", async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    const upstream = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("data: first\n\n"));
        },
      }),
    );
    const wrapped = withConnectionLifetime(upstream);
    const reader = wrapped.body?.getReader();
    expect(reader).toBeTruthy();
    if (!reader) return;
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("data: first");
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    let rest = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += new TextDecoder().decode(chunk.value);
    }
    expect(rest).toContain("event: rotate");
    vi.useRealTimers();
  });
});
