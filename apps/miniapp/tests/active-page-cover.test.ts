import { expect, it, vi } from "vitest";

const { Page } = vi.hoisted(() => {
  const wx = {
    navigateTo: vi.fn(),
    navigateBack: vi.fn(),
    setNavigationBarTitle: vi.fn(),
  };
  const Page = vi.fn();
  Object.assign(globalThis, {
    wx,
    Page,
    __API_ORIGIN__: "https://example.test",
    __STORE_MEDIA__: {},
    __SESSION_STORAGE_KEY__: "diceshock-miniapp-session",
  });
  return { Page };
});

type ActiveBoardGame = {
  id: string;
  schName: string;
  coverUrl: string;
};

type ActiveView = {
  id: string;
  title: string;
  boardGame: ActiveBoardGame;
};

type ActivePageOptions = {
  data: Record<string, unknown>;
  onGameCoverError?: (this: ActivePage) => void;
};

type ActivePage = {
  data: Record<string, unknown> & { active: ActiveView | null };
  setData: (patch: Record<string, unknown>) => void;
};

it("clears the active detail cover after an image error while keeping the game link", async () => {
  await import("../src/pages/active/index");
  let template: ActivePageOptions | undefined;
  for (const call of Page.mock.calls) {
    const candidate = (call as unknown[])[0] as ActivePageOptions | undefined;
    if (
      candidate?.data &&
      "active" in candidate.data &&
      "seatCount" in candidate.data
    ) {
      template = candidate;
      break;
    }
  }
  if (!template) {
    throw new Error("active page template missing");
  }
  const onGameCoverError = template.onGameCoverError;
  if (!onGameCoverError) {
    throw new Error("active page template missing");
  }

  const page: ActivePage = {
    data: {
      ...structuredClone(template.data),
      active: {
        id: "active-1",
        title: "测试桌游局",
        boardGame: {
          id: "game-1",
          schName: "卡坦岛",
          coverUrl: "https://example.test/cdn/gstone-images/645.jpg",
        },
      },
    },
    setData(patch) {
      Object.assign(this.data, patch);
    },
  };

  onGameCoverError.call(page);

  expect(page.data.active?.boardGame.coverUrl).toBe("");
  expect(page.data.active?.boardGame.schName).toBe("卡坦岛");
  expect(page.data.active?.title).toBe("测试桌游局");
});
