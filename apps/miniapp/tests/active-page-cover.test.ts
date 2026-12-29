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

type CoverErrorEvent = {
  currentTarget: {
    dataset: { gameId?: string; cover?: string };
  };
};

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
  onGameCoverError?: (this: ActivePage, e: CoverErrorEvent) => void;
};

type ActivePage = {
  data: Record<string, unknown> & { active: ActiveView | null };
  setData: (patch: Record<string, unknown>) => void;
};

function gameActive(id: string, name: string, coverUrl: string): ActiveView {
  return {
    id,
    title: "测试桌游局",
    boardGame: { id, schName: name, coverUrl },
  };
}

async function loadTemplate() {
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
  const onGameCoverError = template?.onGameCoverError;
  if (!template || !onGameCoverError) {
    throw new Error("active page template missing");
  }
  return { template, onGameCoverError };
}

function createPage(
  template: ActivePageOptions,
  active: ActiveView = gameActive(
    "game-1",
    "卡坦岛",
    "https://example.test/cdn/gstone-images/645.jpg",
  ),
): ActivePage {
  return {
    data: {
      ...structuredClone(template.data),
      active: structuredClone(active),
    },
    setData(this: ActivePage, patch: Record<string, unknown>) {
      Object.assign(this.data, patch);
    },
  } as unknown as ActivePage;
}

it("clears the active detail cover after an image error while keeping the game link", async () => {
  const { template, onGameCoverError } = await loadTemplate();
  const page = createPage(template);
  const cover = "https://example.test/cdn/gstone-images/645.jpg";

  onGameCoverError.call(page, {
    currentTarget: { dataset: { gameId: "game-1", cover } },
  });

  expect(page.data.active?.boardGame.coverUrl).toBe("");
  expect(page.data.active?.boardGame.schName).toBe("卡坦岛");
  expect(page.data.active?.title).toBe("测试桌游局");
});

it("ignores a stale game or cover error on the active detail page", async () => {
  const { template, onGameCoverError } = await loadTemplate();
  const currentCover = "https://example.test/cdn/gstone-images/646.jpg";
  const page = createPage(
    template,
    gameActive("game-2", "璀璨宝石", currentCover),
  );

  onGameCoverError.call(page, {
    currentTarget: {
      dataset: {
        gameId: "game-1",
        cover: "https://example.test/cdn/gstone-images/645.jpg",
      },
    },
  });
  onGameCoverError.call(page, {
    currentTarget: {
      dataset: {
        gameId: "game-2",
        cover: "https://example.test/cdn/gstone-images/645.jpg",
      },
    },
  });

  expect(page.data.active?.boardGame.coverUrl).toBe(currentCover);
  expect(page.data.active?.boardGame.schName).toBe("璀璨宝石");

  onGameCoverError.call(page, {
    currentTarget: {
      dataset: { gameId: "game-2", cover: currentCover },
    },
  });
  expect(page.data.active?.boardGame.coverUrl).toBe("");
});
