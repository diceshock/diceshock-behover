import {
  BoardGameDocument,
  type BoardGameQuery,
} from "../../graphql/__generated__/operations";
import { graphql, mediaUrl } from "../../services/client";
import { definePage } from "../../utils/page";

type GameDetail = NonNullable<BoardGameQuery["ownedBoardGame"]>;

type CategoryItem = { sch_domain_value?: string; eng_domain_value?: string };

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function parseNums(value: string | null | undefined): number[] {
  const parsed = parseJson<unknown>(value, []);
  return Array.isArray(parsed)
    ? parsed.filter((n): n is number => typeof n === "number" && n > 0)
    : [];
}

function rangeText(nums: number[]): string {
  if (nums.length === 0) return "人数未知";
  const sorted = [...nums].sort((a, b) => a - b);
  return sorted[0] === sorted[sorted.length - 1]
    ? `${sorted[0]} 人`
    : `${sorted[0]}-${sorted[sorted.length - 1]} 人`;
}

definePage({
  data: {
    game: null as GameDetail | null,
    name: "",
    engName: "",
    coverUrl: "",
    playerText: "",
    bestText: "",
    categoriesText: "",
    modeText: "",
    difficultyText: "",
    timeText: "",
    yearText: "",
    rating: "",
    stocks: [] as {
      storeId: string;
      storeName: string;
      quantity: number;
    }[],
  },
  gameId: "",
  onLoad(options: Record<string, string | undefined>) {
    this.gameId = options.id ?? "";
  },
  onShow() {
    if (this.gameId) this.reload();
    else this.setData({ error: "桌游链接无效" });
  },
  reload() {
    return this.run(() => this.load());
  },
  onPullDownRefresh() {
    this.reload().finally(() => wx.stopPullDownRefresh());
  },
  onCoverError() {
    this.setData({ coverUrl: "" });
  },
  onShareAppMessage() {
    return {
      title: this.data.name || "桌游详情",
      path: `/pages/game/index?id=${encodeURIComponent(this.gameId)}`,
      imageUrl: this.data.coverUrl || undefined,
    };
  },
  async load() {
    const { ownedBoardGame } = await graphql(BoardGameDocument, {
      id: this.gameId,
    });
    if (!ownedBoardGame) {
      this.setData({ error: "没有找到这款桌游" });
      return;
    }
    const content = parseJson<Record<string, unknown>>(
      ownedBoardGame.content,
      {},
    );
    const categories = parseJson<CategoryItem[]>(ownedBoardGame.category, []);
    const mode = parseJson<CategoryItem | null>(ownedBoardGame.mode, null);
    const difficulty =
      typeof content.difficulty === "number" ? content.difficulty : null;
    const time =
      typeof content.average_time_per_player === "number"
        ? content.average_time_per_player
        : null;
    const year =
      typeof content.publish_year === "number" ? content.publish_year : null;
    if (!this.disposed)
      this.setData({
        game: ownedBoardGame,
        name: ownedBoardGame.schName || ownedBoardGame.engName || "桌游",
        engName: ownedBoardGame.engName ?? "",
        coverUrl: mediaUrl(ownedBoardGame.coverUrl),
        playerText: rangeText(parseNums(ownedBoardGame.playerNum)),
        bestText: (() => {
          const best = parseNums(ownedBoardGame.bestPlayerNum);
          return best.length ? `最佳 ${best.join("/")} 人` : "";
        })(),
        categoriesText: categories
          .map((item) => item.sch_domain_value)
          .filter(Boolean)
          .join(" · "),
        modeText: mode?.sch_domain_value ?? "",
        difficultyText: difficulty ? `${difficulty}/10` : "",
        timeText: time ? `每人约 ${time} 分钟` : "",
        yearText: year ? `${year} 年` : "",
        rating: ownedBoardGame.gstoneRating
          ? ownedBoardGame.gstoneRating.toFixed(1)
          : "",
        stocks: (ownedBoardGame.stocks ?? []).map((stock) => ({
          storeId: stock.storeId,
          storeName: stock.storeName,
          quantity: stock.quantity,
        })),
      });
  },
  start() {
    const name = this.data.name;
    const storeId = this.data.stocks[0]?.storeId ?? "";
    wx.navigateTo({
      url: `/pages/active-edit/index?kind=board&boardGameId=${encodeURIComponent(this.gameId)}&boardGameName=${encodeURIComponent(name)}&storeId=${encodeURIComponent(storeId)}`,
    });
  },
  back() {
    wx.navigateBack();
  },
});
