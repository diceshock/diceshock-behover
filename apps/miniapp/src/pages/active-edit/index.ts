import {
  ActiveDocument,
  CreateActiveDocument,
  StoresDocument,
  UpdateActiveDocument,
} from "../../graphql/__generated__/operations";
import { graphql, token } from "../../services/client";
import { definePage } from "../../utils/page";

type Kind = "board" | "mahjong";
type StoreOption = { id: string; name: string };

const MAHJONG_FORMATS = ["东风", "半庄"];
const DAY_MS = 86400000;

function localDate(offsetDays = 0): string {
  return new Date(Date.now() + 8 * 3600000 + offsetDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function blankDraftData() {
  return {
    editingId: "",
    kind: "board" as Kind,
    title: "",
    content: "",
    boardGameId: "",
    boardGameName: "",
    boardGameCover: "",
    stores: [{ id: "", name: "不指定门店" }] as StoreOption[],
    storeIndex: 0,
    date: localDate(1),
    time: "19:00",
    maxPlayers: "4",
    formatIndex: 0,
    minDate: localDate(0),
    storeIdParam: "",
  };
}

definePage({
  data: {
    ...blankDraftData(),
    formats: MAHJONG_FORMATS,
  },
  detailLoaded: false,
  storesLoaded: false,
  draftOwner: "",
  draftEpoch: 0,
  loginRequested: false,
  onLoad(options: Record<string, string | undefined>) {
    const id = options.id ?? "";
    const kind = options.kind === "mahjong" ? "mahjong" : "board";
    this.setData({
      editingId: id,
      kind,
      storeIdParam: options.storeId ?? "",
      boardGameId: options.boardGameId ?? "",
      boardGameName: options.boardGameName
        ? decodeURIComponent(options.boardGameName)
        : "",
    });
  },
  onShow() {
    const epoch = this.draftEpoch;
    void this.init().catch((error) => {
      if (this.disposed || epoch !== this.draftEpoch) return;
      this.setData({
        error: (error instanceof Error && error.message) || "加载失败，请重试",
      });
    });
  },
  clearSession() {
    this.draftEpoch += 1;
    this.detailLoaded = false;
    this.storesLoaded = false;
    this.draftOwner = "";
    this.loginRequested = false;
    if (this.disposed) return;
    this.setData({
      ...blankDraftData(),
      busy: false,
      error: "登录已过期，请重新登录",
    });
  },
  requestLogin() {
    if (this.loginRequested) return;
    this.loginRequested = true;
    wx.navigateTo({ url: "/pages/login/index" });
  },
  async init() {
    const sessionToken = token();
    if (!sessionToken) {
      if (this.draftOwner) this.clearSession();
      if (!this.loginRequested) {
        this.requestLogin();
      } else if (!this.data.error) {
        this.setData({ error: "请先登录后再发起约局" });
      }
      return;
    }
    this.loginRequested = false;
    if (this.draftOwner && this.draftOwner !== sessionToken) {
      this.clearSession();
    }
    if (!this.draftOwner) {
      this.draftOwner = sessionToken;
      if (this.data.error) this.setData({ error: "" });
    }
    const epoch = this.draftEpoch;
    this.takePickedGame();
    await this.loadStores();
    if (
      this.disposed ||
      epoch !== this.draftEpoch ||
      this.draftOwner !== sessionToken ||
      token() !== sessionToken
    )
      return;
    if (this.data.editingId && !this.detailLoaded) {
      await this.loadActive();
    }
  },
  takePickedGame() {
    const raw = wx.getStorageSync<string>("pending-board-game");
    if (!raw) return;
    wx.removeStorageSync("pending-board-game");
    try {
      const picked = JSON.parse(raw) as {
        id?: string;
        name?: string;
        coverUrl?: string;
      };
      if (picked.id)
        this.setData({
          boardGameId: picked.id,
          boardGameName: picked.name ?? "",
          boardGameCover: picked.coverUrl ?? "",
        });
    } catch {
      // Ignore a malformed handoff and let the user pick again.
    }
  },
  chooseGame() {
    const storeId = this.data.stores[this.data.storeIndex]?.id ?? "";
    wx.navigateTo({
      url: `/pages/games/index?pick=1&storeId=${encodeURIComponent(storeId)}`,
    });
  },
  clearGame() {
    this.setData({ boardGameId: "", boardGameName: "", boardGameCover: "" });
  },
  async loadStores() {
    const epoch = this.draftEpoch;
    const owner = this.draftOwner;
    const { trpgStores } = await graphql(StoresDocument);
    if (
      this.disposed ||
      epoch !== this.draftEpoch ||
      owner !== this.draftOwner ||
      token() !== owner
    )
      return;
    const stores = [
      { id: "", name: "不指定门店" },
      ...trpgStores.map((store) => ({ id: store.id, name: store.name })),
    ];
    // After the first load keep whatever the page is showing; a reload on
    // onShow must not snap the picker back to the initial route parameter
    // (P2-04). "不指定门店" is a real choice and must be preserved too.
    const preferredStoreId = this.storesLoaded
      ? (this.data.stores[this.data.storeIndex]?.id ?? "")
      : this.data.storeIdParam;
    const storeIndex = preferredStoreId
      ? Math.max(
          0,
          stores.findIndex((store) => store.id === preferredStoreId),
        )
      : 0;
    this.storesLoaded = true;
    this.setData({ stores, storeIndex });
  },
  async loadActive() {
    const epoch = this.draftEpoch;
    const owner = this.draftOwner;
    const id = this.data.editingId;
    const { active } = await graphql(ActiveDocument, {
      id,
    });
    if (
      this.disposed ||
      epoch !== this.draftEpoch ||
      owner !== this.draftOwner ||
      token() !== owner ||
      this.data.editingId !== id
    )
      return;
    const storeIndex = this.data.stores.findIndex(
      (store) => store.id === active.storeId,
    );
    this.detailLoaded = true;
    this.setData({
      kind: active.kind === "mahjong" ? "mahjong" : "board",
      title: active.title,
      content: active.content ?? "",
      boardGameId: active.boardGame?.id ?? "",
      boardGameName: active.boardGame?.schName ?? "",
      boardGameCover: active.boardGame?.coverUrl ?? "",
      date: active.date,
      time: active.time ?? "19:00",
      maxPlayers: String(active.maxPlayers),
      storeIndex: Math.max(0, storeIndex),
      formatIndex: Math.max(0, MAHJONG_FORMATS.indexOf(active.format ?? "")),
    });
  },
  pickKind(e: WechatMiniprogram.TouchEvent<object, object, { kind?: Kind }>) {
    const kind = e.currentTarget.dataset.kind ?? "board";
    this.setData({
      kind,
      maxPlayers: kind === "mahjong" ? "4" : this.data.maxPlayers,
    });
  },
  pick(
    e: WechatMiniprogram.CustomEvent<{ value: string | number }> & {
      currentTarget: { dataset: { key: string } };
    },
  ) {
    const key = e.currentTarget.dataset.key;
    if (key === "storeIndex")
      this.setData({ storeIndex: Number(e.detail.value) });
    if (key === "formatIndex")
      this.setData({ formatIndex: Number(e.detail.value) });
    if (key === "date") this.setData({ date: String(e.detail.value) });
    if (key === "time") this.setData({ time: String(e.detail.value) });
  },
  field(
    e: WechatMiniprogram.Input & {
      currentTarget: { dataset: { key: string } };
    },
  ) {
    const key = e.currentTarget.dataset.key;
    if (key === "title") this.setData({ title: e.detail.value });
    if (key === "content") this.setData({ content: e.detail.value });
    if (key === "maxPlayers") this.setData({ maxPlayers: e.detail.value });
  },
  submit() {
    if (this.data.busy) return;
    const sessionToken = token();
    if (!sessionToken) {
      this.setData({ error: "请先登录后再提交" });
      this.loginRequested = false;
      this.requestLogin();
      return;
    }
    if (this.draftOwner !== sessionToken) {
      const hadDraft = !!this.draftOwner;
      this.clearSession();
      this.draftOwner = sessionToken;
      this.setData({
        error: hadDraft
          ? "账号已切换，上一账号的草稿已清空，请重新填写"
          : "登录状态已更新，请重新填写",
      });
      return;
    }
    const d = this.data;
    const title = d.title.trim();
    const content = d.content.trim();
    if (!title) {
      this.setData({ error: "请填写约局标题" });
      return;
    }
    if (!d.date) {
      this.setData({ error: "请选择日期" });
      return;
    }
    const maxPlayers = Number(d.maxPlayers);
    if (d.kind === "mahjong") {
      if (maxPlayers !== 3 && maxPlayers !== 4) {
        this.setData({ error: "日麻局需要 3 人或 4 人" });
        return;
      }
    } else if (
      !Number.isInteger(maxPlayers) ||
      maxPlayers < 2 ||
      maxPlayers > 50
    ) {
      this.setData({ error: "桌游局需要 2 到 50 人" });
      return;
    }
    const format = d.kind === "mahjong" ? d.formats[d.formatIndex] : undefined;
    const store = d.stores[d.storeIndex];
    const editingId = d.editingId;
    const kind = d.kind;
    const boardGameId = d.boardGameId;
    const storeId = store?.id;
    const date = d.date;
    const time = d.time;
    const epoch = this.draftEpoch;
    const owner = this.draftOwner;
    const isStale = () =>
      this.disposed ||
      epoch !== this.draftEpoch ||
      this.draftOwner !== owner ||
      token() !== owner;
    this.setData({ busy: true, error: "" });
    void (async () => {
      if (editingId) {
        await graphql(UpdateActiveDocument, {
          input: {
            id: editingId,
            title,
            format: format ?? null,
            boardGameId: boardGameId || null,
            date,
            time: time || null,
            maxPlayers,
            content: content || null,
          },
        });
        if (isStale()) return;
        wx.navigateBack();
        return;
      }
      const { createActive } = await graphql(CreateActiveDocument, {
        input: {
          title,
          kind,
          format,
          boardGameId: boardGameId || undefined,
          storeId: storeId || undefined,
          date,
          time: time || undefined,
          maxPlayers,
          content: content || undefined,
        },
      });
      if (isStale()) return;
      wx.redirectTo({
        url: `/pages/active/index?id=${encodeURIComponent(createActive.id)}`,
      });
    })()
      .catch((error: unknown) => {
        if (isStale()) return;
        this.setData({
          error:
            (error instanceof Error && error.message) || "操作失败，请重试",
        });
      })
      .finally(() => {
        if (
          this.disposed ||
          epoch !== this.draftEpoch ||
          this.draftOwner !== owner
        )
          return;
        this.setData({ busy: false });
      });
  },
  cancel() {
    wx.navigateBack();
  },
});
