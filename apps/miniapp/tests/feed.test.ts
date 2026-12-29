/**
 * Feed date tabs: TRPG sessions use an exclusive `dateTo` while player actives
 * use an inclusive one. Both lists must still cover the selected last day
 * (P1-01), and the cards must count seats without watchers (P2-06).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActiveItem,
  applyFeedCoverFailures,
  buildFeed,
  clearFeedCover,
  dateTabFilters,
  feedCoverFailureKey,
} from "../src/utils/feed";

vi.hoisted(() => {
  Object.assign(globalThis, {
    __API_ORIGIN__: "https://example.test",
    __STORE_MEDIA__: {},
    __SESSION_STORAGE_KEY__: "diceshock-miniapp-session",
  });
});

afterEach(() => vi.useRealTimers());

function freeze(date: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(`${date}T10:00:00+08:00`));
}

function activeItem(overrides: Record<string, unknown> = {}): ActiveItem {
  const registration = (id: string, isWatching: boolean) => ({
    id,
    activeId: "a1",
    userId: id,
    isWatching,
    nickname: id,
    avatarUrl: null,
    createdAt: null,
  });
  return {
    id: "a1",
    title: "周六晚桌游",
    kind: "board",
    date: "2026-12-12",
    time: "19:00",
    maxPlayers: 4,
    storeId: "s1",
    boardGame: null,
    registrations: [
      registration("u1", false),
      registration("u2", false),
      registration("u3", true),
    ],
    ...overrides,
  } as unknown as ActiveItem;
}

function feedCard(item: ActiveItem) {
  const feed = buildFeed({
    sessionCards: [],
    actives: [item],
    storeNames: new Map([["s1", "光谷"]]) as Map<string, string>,
    branch: "",
    dateTab: "",
    kind: "board",
  });
  return feed[0]?.cards[0];
}

describe("date tab bounds", () => {
  it("1 | today keeps today for both APIs (Friday)", () => {
    freeze("2026-12-11");
    // TRPG: exclusive upper bound = tomorrow; actives: inclusive = today.
    expect(dateTabFilters("today")).toEqual({
      trpg: { dateFrom: "2026-12-11", dateTo: "2026-12-12" },
      actives: { dateFrom: "2026-12-11", dateTo: "2026-12-11" },
    });
  });

  it("2 | tomorrow keeps tomorrow for both APIs", () => {
    freeze("2026-12-11");
    expect(dateTabFilters("tomorrow")).toEqual({
      trpg: { dateFrom: "2026-12-12", dateTo: "2026-12-13" },
      actives: { dateFrom: "2026-12-12", dateTo: "2026-12-12" },
    });
  });

  it("3 | weekend from Friday covers Saturday and Sunday", () => {
    freeze("2026-12-11");
    expect(dateTabFilters("weekend")).toEqual({
      trpg: { dateFrom: "2026-12-12", dateTo: "2026-12-14" },
      actives: { dateFrom: "2026-12-12", dateTo: "2026-12-13" },
    });
  });

  it("4 | weekend on Saturday still includes Sunday", () => {
    freeze("2026-12-12");
    expect(dateTabFilters("weekend")).toEqual({
      trpg: { dateFrom: "2026-12-12", dateTo: "2026-12-14" },
      actives: { dateFrom: "2026-12-12", dateTo: "2026-12-13" },
    });
  });

  it("5 | weekend on Sunday still includes Sunday", () => {
    freeze("2026-12-13");
    expect(dateTabFilters("weekend")).toEqual({
      trpg: { dateFrom: "2026-12-13", dateTo: "2026-12-14" },
      actives: { dateFrom: "2026-12-13", dateTo: "2026-12-13" },
    });
  });

  it("6 | no tab sends no date filters", () => {
    expect(dateTabFilters("")).toEqual({ trpg: {}, actives: {} });
  });
});

describe("active card seats", () => {
  beforeEach(() => freeze("2026-12-12"));

  it("7 | watchers do not consume seats", () => {
    const card = feedCard(activeItem());
    expect(card?.typeLabel).toBe("2 / 4 人");
    expect(card?.seatLabel).toBe("还差 2 人");
    expect(card?.statusLabel).toBe("招募中");
  });

  it("8 | full is based on non-watching registrations", () => {
    const card = feedCard(activeItem({ maxPlayers: 2 }));
    expect(card?.seatLabel).toBe("已满");
    expect(card?.statusLabel).toBe("已满");
  });

  it("9 | resolves a relative board-game cover URL against the API origin", () => {
    const card = feedCard(
      activeItem({
        boardGame: {
          schName: "卡坦岛",
          coverUrl: "/cdn/gstone-images/645.jpg",
        },
      }),
    );
    expect(card?.cover).toBe("https://example.test/cdn/gstone-images/645.jpg");
  });

  it("9b | keeps an absolute GraphQL cover URL unchanged", () => {
    const coverUrl =
      "https://diceshock.com/cdn/gstone-images/645.jpg?v=12345678";
    const card = feedCard(
      activeItem({
        boardGame: { schName: "卡坦岛", coverUrl },
      }),
    );
    expect(card?.cover).toBe(coverUrl);
  });

  it("10 | clears a failed cover immutably so the card can fall back", () => {
    const feed = buildFeed({
      sessionCards: [],
      actives: [
        activeItem({
          boardGame: {
            schName: "卡坦岛",
            coverUrl: "/cdn/gstone-images/645.jpg",
          },
        }),
      ],
      storeNames: new Map([["s1", "光谷"]]),
      branch: "",
      dateTab: "",
      kind: "board",
    });
    const cleared = clearFeedCover(feed, "a1");
    expect(cleared).not.toBe(feed);
    expect(cleared[0]?.cards[0]?.cover).toBe("");
    expect(feed[0]?.cards[0]?.cover).toBe(
      "https://example.test/cdn/gstone-images/645.jpg",
    );
    expect(clearFeedCover(cleared, "a1")).toBe(cleared);
    expect(clearFeedCover(feed, "a1", "https://example.test/other.jpg")).toBe(
      feed,
    );
  });

  it("11 | keeps a failure keyed to its URL so a new cover version can retry", () => {
    const feedFor = (coverUrl: string) =>
      buildFeed({
        sessionCards: [],
        actives: [
          activeItem({
            boardGame: { schName: "卡坦岛", coverUrl },
          }),
        ],
        storeNames: new Map([["s1", "光谷"]]),
        branch: "",
        dateTab: "",
        kind: "board",
      });
    const originalCover = "/cdn/gstone-images/645.jpg";
    const failedUrl = "https://example.test/cdn/gstone-images/645.jpg";
    const failures = new Set([feedCoverFailureKey("a1", failedUrl)]);
    const original = feedFor(originalCover);

    const cleared = applyFeedCoverFailures(original, failures);
    expect(cleared[0]?.cards[0]?.cover).toBe("");
    expect(original[0]?.cards[0]?.cover).toBe(failedUrl);

    const updated = feedFor(`${originalCover}?v=2`);
    expect(applyFeedCoverFailures(updated, failures)[0]?.cards[0]?.cover).toBe(
      "https://example.test/cdn/gstone-images/645.jpg?v=2",
    );
  });
});
