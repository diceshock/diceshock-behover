import {
  BoardGamesDocument,
  type BoardGamesQuery,
  StoresDocument,
} from "../../graphql/__generated__/operations";
import { graphql } from "../../services/client";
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
    storeChips: [{ id: "", name: "全部门店" }] as {
      id: string;
      name: string;
    }[],
  },
  onLoad(options: Record<string, string | undefined>) {
    const stored = wx.getStorageSync<string>("board-game-store") ?? "";
    this.setData({
      pickMode: options.pick === "1",
      storeId: options.storeId ?? stored,
    });
  },
  onShow() {
    this.loadStores();
    this.load(false);
  },
  async loadStores() {
    const { trpgStores } = await graphql(StoresDocument);
    if (!this.disposed)
      this.setData({
        storeChips: [
          { id: "", name: "全部门店" },
          ...trpgStores.map((store) => ({
            id: store.id,
            name: store.name,
          })),
        ],
      });
  },
  pickStore(e: WechatMiniprogram.TouchEvent<object, object, { id: string }>) {
    const storeId = e.currentTarget.dataset.id ?? "";
    if (storeId === this.data.storeId) return;
    wx.setStorageSync("board-game-store", storeId);
    this.setData({ storeId, games: [] });
    this.load(false);
  },
  onPullDownRefresh() {
    this.load(false).finally(() => wx.stopPullDownRefresh());
  },
  onCoverError(
    e: WechatMiniprogram.TouchEvent<object, object, { id: string }>,
  ) {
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
    return this.run(async () => {
      const previous = append ? this.data.games : [];
      const { ownedBoardGames } = await graphql(BoardGamesDocument, {
        input: {
          searchWords: this.data.search.trim() || undefined,
          numOfPlayers: this.data.player ? Number(this.data.player) : undefined,
          storeId: this.data.storeId || undefined,
          pagination: { offset: previous.length, limit: 20 },
        },
      });
      if (!this.disposed)
        this.setData({
          games: [...previous, ...ownedBoardGames.map(toCard)],
          hasMore: ownedBoardGames.length === 20,
        });
    });
  },
  inputSearch(e: WechatMiniprogram.Input) {
    this.setData({ search: e.detail.value });
  },
  search() {
    if (this.data.busy) return;
    this.setData({ games: [] });
    this.load(false);
  },
  pickPlayer(e: WechatMiniprogram.TouchEvent<object, object, { key: string }>) {
    const player = (e.currentTarget.dataset.key ?? "") as
      | ""
      | "2"
      | "3"
      | "4"
      | "5"
      | "6";
    if (player === this.data.player) return;
    this.setData({ player, games: [] });
    this.load(false);
  },
  more() {
    this.run(() => this.load(true));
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
      wx.setStorageSync(
        PICK_STORAGE,
        JSON.stringify({ id, name, coverUrl: cover }),
      );
      wx.navigateBack();
      return;
    }
    wx.navigateTo({ url: `/pages/game/index?id=${encodeURIComponent(id)}` });
  },
});
