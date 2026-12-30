import { describe, expect, it } from "vitest";
import { SessionsDocument } from "../src/graphql/__generated__/operations";
import { recruitmentBoard } from "../src/utils/board";
import { buildFeed } from "../src/utils/feed";
import { priceDetail, priceText, sessionView } from "../src/utils/session";

describe("session fee copy", () => {
  it("formats whole-yuan fees", () => {
    expect(priceText(11800)).toBe("¥118 / 人");
  });

  it("keeps cents for non-integer yuan", () => {
    expect(priceText(11850)).toBe("¥118.50 / 人");
  });

  it("falls back to pay-at-store when the fee is zero", () => {
    expect(priceText(0)).toBe("到店支付");
    expect(priceText(-1)).toBe("到店支付");
  });

  it("describes how the fee is collected", () => {
    expect(priceDetail(11800)).toBe("到场后向门店支付");
    expect(priceDetail(0)).toBe("到店按门店价格支付");
  });
});

describe("session cards show my intent registration", () => {
  const row = {
    id: "session-1",
    title: "周末测试团",
    description: "测试",
    storeId: null,
    storeName: "地点待定",
    address: null,
    tableName: null,
    hostName: "主持",
    moduleName: "",
    gameSystem: "COC",
    status: "published",
    startsAt: null,
    deadline: null,
    priorityUntil: null,
    durationMinutes: 240,
    sessionType: "test",
    feeCents: 0,
    minimum: 4,
    capacity: 6,
    remaining: 6,
    confirmedCount: 0,
    pendingCount: 0,
    interestedCount: 2,
    timeHint: "",
    tags: [],
    registrationOpen: true,
  };

  it("the home session list asks for my booking status and the interest count", () => {
    const query = SessionsDocument.toString();
    expect(query).toContain("interestedCount");
    expect(query).toContain("...BookingStatusFields");
    expect(query).not.toContain("...BookingFields");
    expect(query).toContain("fragment BookingStatusFields on TrpgSession");
  });

  it("renders the booking label on a home-list card", () => {
    const groups = recruitmentBoard([
      { ...row, booking: { status: "interested" } },
    ]);
    const card = groups[0]?.cards[0];
    expect(card?.interestedCount).toBe(2);
    expect(card?.bookingText).toBe("已登记意向");
    expect(card?.seatLabel).toBe("已有 2 人登记意向");

    const feed = buildFeed({
      sessionCards: groups.flatMap((group) => group.cards),
      actives: [],
      storeNames: new Map(),
      branch: "",
      dateTab: "",
      kind: "trpg",
    });
    expect(feed[0]?.cards[0]?.bookingText).toBe("已登记意向");
    expect(feed[0]?.cards[0]?.seatLabel).toBe("已有 2 人登记意向");
  });

  it("falls back to open intent registration when nobody has registered yet", () => {
    const groups = recruitmentBoard([{ ...row, interestedCount: 0 }]);
    expect(groups[0]?.cards[0]?.seatLabel).toBe("开放意向登记");
  });

  it("shows the intent count on the public detail view", () => {
    expect(sessionView(row).interestedCount).toBe(2);
  });
});
