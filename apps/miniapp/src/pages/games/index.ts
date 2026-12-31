import {
  BoardGamesDocument,
  type BoardGamesQuery,
  StoresDocument,
} from "../../graphql/__generated__/operations";
import { currentSessionMarker, graphql } from "../../services/client";
import { definePage } from "../../utils/page";

type GameItem = BoardGamesQuery["ownedBoardGames"][number];

type GameCard = {
  id: string;
  name: string;
  playerText: string;
  bestText: string;
  coverUrl: string;
  rating: string;
  initial: string;
  stockText: string;
};

const PICK_STORAGE = "pending-board-game";
const STORE_PREF_STORAGE = "board-game-store";

function readStorePreference(): string {
  try {
    return wx.getStorageSync<string>(STORE_PREF_STORAGE) ?? "";
  } catch {
    return "";
  }
}

function writeStorePreference(storeId: string) {
  try {
    wx.setStorageSync(STORE_PREF_STORAGE, storeId);
  } catch {
    // The preferred store is optional; the page can continue in memory.
  }
}

function listCriteriaKey(
  storeId: string,
  searchWords: string,
  numOfPlayers?: number,
) {
  return JSON.stringify({ storeId, searchWords, numOfPlayers });
}

function boardRequestKey(criteriaKey: string, offset: number) {
  return JSON.stringify({ criteriaKey, offset, limit: 20 });
}

function removePendingPick() {
  try {
    wx.removeStorageSync(PICK_STORAGE);
  } catch {
    // The cache is advisory; a storage failure must never block page cleanup.
  }
}

function parseNums(value: string | null | undefined): number[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((n): n is number => typeof n === "number" && n > 0)
      : [];
  } catch {
    return [];
  }
}

function playerText(nums: number[]): string {
  if (nums.length === 0) return "人数未知";
  const sorted = [...nums].sort((a, b) => a - b);
  if (sorted[0] === sorted[sorted.length - 1]) return `${sorted[0]} 人`;
  return `${sorted[0]}-${sorted[sorted.length - 1]} 人`;
}

function toCard(game: GameItem): GameCard {
  const nums = parseNums(game.playerNum);
  const best = parseNums(game.bestPlayerNum);
  return {
    id: game.id,
    name: game.schName || game.engName || "未命名桌游",
    playerText: playerText(nums),
    bestText: best.length ? `最佳 ${best.join("/")} 人` : "",
    coverUrl: game.coverUrl ?? "",
    rating: game.gstoneRating ? game.gstoneRating.toFixed(1) : "",
    initial: (game.schName || game.engName || "桌游").slice(0, 2),
    stockText:
      typeof game.stock === "number" && game.stock > 0
        ? `在店 ${game.stock} 套`
        : "",
  };
}

definePage({
  data: {
    search: "",
    player: "" as "" | "2" | "3" | "4" | "5" | "6",
    playerChips: [
      { key: "", label: "不限" },
      { key: "2", label: "2 人" },
      { key: "3", label: "3 人" },
      { key: "4", label: "4 人" },
      { key: "5", label: "5 人" },
      { key: "6", label: "6 人" },
    ],
    games: [] as GameCard[],
    hasMore: false,
    pickMode: false,
    storeId: "",
    storeChips: [] as { id: string; name: string }[],
  },
  pickSource: "",
  searchTimer: null as ReturnType<typeof setTimeout> | null,
  loadSeq: 0,
  activeLoad: null as {
    key: string;
    requestId: number;
    promise: Promise<void>;
  } | null,
  storesSeq: 0,
  storeState: "idle" as "idle" | "loading" | "ready" | "failed",
  listQueryKey: "",
  onLoad(options: Record<string, string | undefined>) {
    const stored = readStorePreference();
    this.pickSource = options.pickSource ?? "";
    this.setData({
      pickMode: options.pick === "1",
      storeId: options.storeId ?? stored,
    });
  },
  onShow() {
    void this.ensureStores();
  },
  clearSearchTimer() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
  },
  onUnload() {
    this.clearSearchTimer();
    this.loadSeq += 1;
    this.activeLoad = null;
    this.storesSeq += 1;
    this.listQueryKey = "";
  },
  clearSession() {
    this.pickSource = "";
    removePendingPick();
  },
  async ensureStores() {
    const requestId = ++this.storesSeq;
    if (this.storeState !== "ready") this.storeState = "loading";
    try {
      const { trpgStores } = await graphql(StoresDocument);
      if (this.disposed || requestId !== this.storesSeq) return;
      const chips = trpgStores.map((store) => ({
        id: store.id,
        name: store.name,
      }));
      const stored = readStorePreference();
      const storeId = chips.some((store) => store.id === this.data.storeId)
        ? this.data.storeId
        : chips.some((store) => store.id === stored)
          ? stored
          : (chips[0]?.id ?? "");
      const storeChanged = storeId !== this.data.storeId;
      const currentListKey = listCriteriaKey(
        storeId,
        this.data.search.trim(),
        this.data.player ? Number(this.data.player) : undefined,
      );
      const firstPageKey = boardRequestKey(currentListKey, 0);
      const reuseActive = this.activeLoad?.key === firstPageKey;
      const clearList = storeChanged || this.listQueryKey !== currentListKey;
      if (!reuseActive) {
        this.loadSeq += 1;
        this.activeLoad = null;
      }
      if (clearList) this.listQueryKey = "";
      this.storeState = "ready";
      this.setData({
        storeChips: chips,
        storeId,
        ...(clearList ? { games: [], hasMore: false } : {}),
      });
      writeStorePreference(storeId);
      this.clearSearchTimer();
      await this.load(false);
    } catch (error) {
      if (this.disposed || requestId !== this.storesSeq) return;
      if (this.storeState !== "ready") this.storeState = "failed";
      this.setData({
        error: error instanceof Error ? error.message : "门店加载失败",
      });
    }
  },
  pickStore(e: WechatMiniprogram.TouchEvent<object, object, { id: string }>) {
    if (this.disposed) return;
    const storeId = e.currentTarget.dataset.id ?? "";
    if (!storeId || storeId === this.data.storeId) return;
    this.storesSeq += 1;
    this.clearSearchTimer();
    this.listQueryKey = "";
    writeStorePreference(storeId);
    this.setData({ storeId, games: [], hasMore: false });
    void this.load(false);
  },
  onPullDownRefresh() {
    this.ensureStores().finally(() => {
      if (!this.disposed) wx.stopPullDownRefresh();
    });
  },
  onCoverError(
    e: WechatMiniprogram.TouchEvent<object, object, { id: string }>,
  ) {
    if (this.disposed) return;
    const id = e.currentTarget.dataset.id;
    this.setData({
      games: this.data.games.map((game) =>
        game.id === id ? { ...game, coverUrl: "" } : game,
      ),
    });
  },
  onShareAppMessage() {
    return { title: "骰子奇兵桌游库", path: "/pages/games/index" };
  },
  load(append: boolean) {
    if (this.disposed) return Promise.resolve();
    if (this.storeState !== "ready") return Promise.resolve();
    const storeId = this.data.storeId;
    const searchWords = this.data.search.trim();
    const numOfPlayers = this.data.player
      ? Number(this.data.player)
      : undefined;
    const criteriaKey = listCriteriaKey(storeId, searchWords, numOfPlayers);
    if (append) {
      if (this.searchTimer || !this.data.hasMore) return Promise.resolve();
      if (this.listQueryKey !== criteriaKey) return Promise.resolve();
    }
    const offset = append ? this.data.games.length : 0;
    const key = boardRequestKey(criteriaKey, offset);
    if (append && this.activeLoad?.key === boardRequestKey(criteriaKey, 0))
      return Promise.resolve();
    if (this.activeLoad?.key === key) return this.activeLoad.promise;
    const requestId = ++this.loadSeq;
    const previous = append ? [...this.data.games] : [];
    const promise = (async () => {
      this.setData({ busy: true, error: "" });
      try {
        const { ownedBoardGames } = await graphql(BoardGamesDocument, {
          input: {
            searchWords: searchWords || undefined,
            numOfPlayers,
            storeId: storeId || undefined,
            pagination: { offset, limit: 20 },
          },
        });
        if (this.disposed || requestId !== this.loadSeq) return;
        this.listQueryKey = criteriaKey;
        this.setData({
          games: [...previous, ...ownedBoardGames.map(toCard)],
          hasMore: ownedBoardGames.length === 20,
          busy: false,
          error: "",
        });
      } catch (error) {
        if (this.disposed || requestId !== this.loadSeq) return;
        this.setData({
          busy: false,
          error: error instanceof Error ? error.message : "桌游加载失败",
        });
      } finally {
        if (this.activeLoad?.requestId === requestId) this.activeLoad = null;
      }
    })();
    this.activeLoad = { key, requestId, promise };
    return promise;
  },
  inputSearch(e: WechatMiniprogram.Input) {
    if (this.disposed) return;
    const value = e.detail.value;
    if (value !== this.data.search) {
      this.loadSeq += 1;
      this.activeLoad = null;
    }
    this.setData({ search: value, hasMore: false });
    this.clearSearchTimer();
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      if (this.disposed) return;
      this.search();
    }, 350);
  },
  search() {
    if (this.disposed) return Promise.resolve();
    this.clearSearchTimer();
    this.listQueryKey = "";
    this.setData({ games: [], hasMore: false });
    return this.load(false);
  },
  clearSearch() {
    if (this.disposed) return;
    this.clearSearchTimer();
    this.setData({ search: "" });
    void this.search();
  },
  pickPlayer(e: WechatMiniprogram.TouchEvent<object, object, { key: string }>) {
    if (this.disposed) return;
    const player = (e.currentTarget.dataset.key ?? "") as
      | ""
      | "2"
      | "3"
      | "4"
      | "5"
      | "6";
    if (player === this.data.player) return;
    this.clearSearchTimer();
    this.listQueryKey = "";
    this.setData({ player, games: [], hasMore: false });
    void this.load(false);
  },
  more() {
    if (this.disposed || this.searchTimer || !this.data.hasMore) return;
    const criteriaKey = listCriteriaKey(
      this.data.storeId,
      this.data.search.trim(),
      this.data.player ? Number(this.data.player) : undefined,
    );
    if (this.listQueryKey !== criteriaKey) return;
    return this.load(true);
  },
  open(
    e: WechatMiniprogram.TouchEvent<
      object,
      object,
      { id: string; name: string; cover: string }
    >,
  ) {
    const { id, name, cover } = e.currentTarget.dataset;
    if (this.data.pickMode) {
      let owner = "";
      try {
        owner = currentSessionMarker();
      } catch {
        owner = "";
      }
      if (!owner || !this.pickSource) {
        this.setData({
          error: owner
            ? "选择入口已失效，请返回约局页重新选择"
            : "请先登录后再选择桌游",
        });
        return;
      }
      this.setData({ error: "" });
      try {
        wx.setStorageSync(
          PICK_STORAGE,
          JSON.stringify({
            id,
            name,
            coverUrl: cover,
            source: this.pickSource,
            owner,
          }),
        );
      } catch {
        this.setData({ error: "桌游选择保存失败，请重试" });
        return;
      }
      wx.navigateBack();
      return;
    }
    wx.navigateTo({
      url: `/pages/game/index?id=${encodeURIComponent(id)}&storeId=${encodeURIComponent(this.data.storeId)}`,
    });
  },
});
