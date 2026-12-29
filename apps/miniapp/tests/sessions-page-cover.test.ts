import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  ActivesDocument,
  SessionsDocument,
} from "../src/graphql/__generated__/operations";

type RequestOptions = {
  data: {
    query?: string;
    variables?: {
      input?: { pagination?: { offset?: number } };
    };
  };
  fail?: () => void;
  success: (result: { statusCode: number; data: unknown }) => void;
};

const { wx, Page } = vi.hoisted(() => {
  const wx = {
    getStorageSync: vi.fn(),
    setStorageSync: vi.fn(),
    removeStorageSync: vi.fn(),
    request: vi.fn(),
    navigateTo: vi.fn(),
    stopPullDownRefresh: vi.fn(),
  };
  const Page = vi.fn();
  Object.assign(globalThis, {
    wx,
    Page,
    __API_ORIGIN__: "https://example.test",
    __STORE_MEDIA__: {},
    __SESSION_STORAGE_KEY__: "diceshock-miniapp-session",
  });
  return { wx, Page };
});

type FeedCardView = { id: string; cover: string };
type FeedGroupView = { cards: FeedCardView[] };

type SessionsPage = {
  data: {
    feed: FeedGroupView[];
    actives: unknown[];
    [key: string]: unknown;
  };
  disposed: boolean;
  feedCoverFailures: Set<string>;
  setData: (patch: Record<string, unknown>) => void;
  load: (append: boolean) => Promise<void>;
  onFeedCoverError: (e: {
    currentTarget: { dataset: { id?: string; cover?: string } };
  }) => void;
};

type SessionsTemplate = Record<string, unknown> & {
  data: Record<string, unknown>;
};

let template: SessionsTemplate;
let activePages = new Map<number, Array<Record<string, unknown>>>();

function activeItem(id: string, coverUrl: string) {
  return {
    id,
    title: `约局 ${id}`,
    kind: "board",
    format: null,
    date: "2099-01-01",
    time: "19:00",
    maxPlayers: 4,
    content: "",
    isGame: true,
    storeId: "s1",
    creatorId: "u1",
    boardGame: {
      id: `game-${id}`,
      schName: "卡坦岛",
      coverUrl,
      playerNum: 4,
      bestPlayerNum: 4,
    },
    isOfficial: false,
    publicCreator: { id: "u1", nickname: "", avatarUrl: "" },
    registrations: [],
  };
}

function instantiate(): SessionsPage {
  return {
    ...template,
    data: structuredClone(template.data) as SessionsPage["data"],
    disposed: false,
    feedCoverFailures: new Set<string>(),
    setData(this: SessionsPage, patch: Record<string, unknown>) {
      Object.assign(this.data, patch);
    },
  } as unknown as SessionsPage;
}

function card(page: SessionsPage, id: string): FeedCardView | undefined {
  return page.data.feed
    .flatMap((group) => group.cards)
    .find((item) => item.id === id);
}

beforeAll(async () => {
  await import("../src/pages/sessions/index");
  for (const call of Page.mock.calls) {
    const candidate = (call as unknown[])[0] as
      | { data?: Record<string, unknown> }
      | undefined;
    if (
      candidate?.data &&
      "feed" in candidate.data &&
      "actives" in candidate.data
    ) {
      template = candidate as SessionsTemplate;
      break;
    }
  }
  if (!template) throw new Error("sessions page template missing");
});

beforeEach(() => {
  vi.clearAllMocks();
  activePages = new Map([
    [0, [activeItem("a1", "/cdn/gstone-images/645.jpg")]],
    [1, [activeItem("a2", "/cdn/gstone-images/646.jpg")]],
  ]);
  wx.getStorageSync.mockReturnValue("");
  wx.request.mockImplementation((options: RequestOptions) => {
    const query = options.data.query ?? "";
    if (query === SessionsDocument.toString()) {
      options.success({
        statusCode: 200,
        data: {
          data: {
            trpgStores: [],
            trpgSessions: { items: [], hasMore: false },
          },
        },
      });
      return;
    }
    if (query === ActivesDocument.toString()) {
      const offset = options.data.variables?.input?.pagination?.offset ?? 0;
      const items = activePages.get(offset) ?? [];
      options.success({
        statusCode: 200,
        data: {
          data: {
            actives: {
              items,
              pageInfo: {
                hasMore: offset === 0,
                total: 2,
              },
            },
          },
        },
      });
      return;
    }
    options.fail?.();
  });
});

it("keeps a failed home cover hidden while appending pages, then retries on refresh", async () => {
  const page = instantiate();

  await page.load(false);
  expect(card(page, "a1")?.cover).toBe(
    "https://example.test/cdn/gstone-images/645.jpg",
  );

  page.onFeedCoverError({
    currentTarget: {
      dataset: {
        id: "a1",
        cover: "https://example.test/cdn/gstone-images/645.jpg",
      },
    },
  });
  expect(card(page, "a1")?.cover).toBe("");
  expect(page.feedCoverFailures.size).toBe(1);

  await page.load(true);
  expect(card(page, "a1")?.cover).toBe("");
  expect(card(page, "a2")?.cover).toBe(
    "https://example.test/cdn/gstone-images/646.jpg",
  );
  expect(page.feedCoverFailures.size).toBe(1);

  await page.load(false);
  expect(card(page, "a1")?.cover).toBe(
    "https://example.test/cdn/gstone-images/645.jpg",
  );
  expect(page.feedCoverFailures.size).toBe(0);
});

it("allows a changed cover URL to render after a version update", async () => {
  const page = instantiate();
  await page.load(false);
  page.onFeedCoverError({
    currentTarget: {
      dataset: {
        id: "a1",
        cover: "https://example.test/cdn/gstone-images/645.jpg",
      },
    },
  });

  page.data.actives = [activeItem("a1", "/cdn/gstone-images/645.jpg?v=2")];
  const rebuild = template.rebuildFeed as (this: SessionsPage) => void;
  rebuild.call(page);

  expect(card(page, "a1")?.cover).toBe(
    "https://example.test/cdn/gstone-images/645.jpg?v=2",
  );
});

it("ignores a late error from the previous cover URL after a refresh", async () => {
  const page = instantiate();
  await page.load(false);
  const oldCover = "https://example.test/cdn/gstone-images/645.jpg";

  activePages.set(0, [activeItem("a1", "/cdn/gstone-images/645.jpg?v=2")]);
  await page.load(false);
  const newCover = "https://example.test/cdn/gstone-images/645.jpg?v=2";
  expect(card(page, "a1")?.cover).toBe(newCover);

  page.onFeedCoverError({
    currentTarget: {
      dataset: { id: "a1", cover: oldCover },
    },
  });

  expect(card(page, "a1")?.cover).toBe(newCover);
  expect(page.feedCoverFailures.size).toBe(0);
});
