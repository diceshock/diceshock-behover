import {
  ActiveDocument,
  CreateActiveDocument,
  StoresDocument,
  UpdateActiveDocument,
} from "../../graphql/__generated__/operations";
import {
  currentSessionMarker,
  graphql,
  graphqlWithSession,
  readSession,
  SESSION_UNAVAILABLE_MESSAGE,
  sessionBoundState,
} from "../../services/client";
import { definePage } from "../../utils/page";

type Kind = "board" | "mahjong";
type StoreOption = { id: string; name: string };
type PickedBoardGame = {
  id?: string;
  name?: string;
  coverUrl?: string;
  source?: string;
  owner?: string;
};
type RoutePrefill = {
  editingId: string;
  kind: Kind;
  storeIdParam: string;
  boardGameId: string;
  boardGameName: string;
};

type StoreSelectionState = {
  storeIndex: number;
  preselectMissing: boolean;
  choiceMissing: boolean;
  error: string;
};

type StoreSelectionSource =
  | "route"
  | "manual"
  | "none"
  | "invalid-route"
  | "invalid-manual";

function resolveStoreSelection(input: {
  stores: StoreOption[];
  editingId: string;
  editingStoreId: string;
  storeIdParam: string;
  chosenStoreId: string;
  source: StoreSelectionSource;
  storesLoaded: boolean;
  storeLoadFailed: boolean;
}): StoreSelectionState {
  const none: StoreSelectionState = {
    storeIndex: 0,
    preselectMissing: false,
    choiceMissing: false,
    error: "",
  };
  if (input.editingId) {
    const matched = input.editingStoreId
      ? input.stores.findIndex((store) => store.id === input.editingStoreId)
      : -1;
    return { ...none, storeIndex: matched >= 0 ? matched : 0 };
  }
  const matchStore = (id: string) =>
    id ? input.stores.findIndex((store) => store.id === id) : -1;
  if (input.source === "invalid-route")
    return {
      ...none,
      preselectMissing: true,
      error:
        "预选门店不存在或已停用，请重新选择门店或选择「不指定门店」后再提交",
    };
  if (input.source === "invalid-manual")
    return {
      ...none,
      choiceMissing: true,
      error:
        "所选门店不存在或已停用，请重新选择门店或选择「不指定门店」后再提交",
    };
  if (!input.storesLoaded) {
    if (input.source === "route" && input.storeIdParam)
      return {
        ...none,
        error: input.storeLoadFailed
          ? "门店信息加载失败，请重试加载或选择「不指定门店」后再提交"
          : "正在加载门店信息，请稍候",
      };
    return none;
  }
  if (input.source === "none") return none;
  const matched = matchStore(input.chosenStoreId);
  if (matched >= 0) return { ...none, storeIndex: matched };
  if (input.source === "manual")
    return {
      ...none,
      choiceMissing: true,
      error:
        "所选门店不存在或已停用，请重新选择门店或选择「不指定门店」后再提交",
    };
  return {
    ...none,
    preselectMissing: true,
    error: "预选门店不存在或已停用，请重新选择门店或选择「不指定门店」后再提交",
  };
}

const MAHJONG_FORMATS = ["东风", "半庄"];
const MAHJONG_FORMAT_OPTIONS = ["未设置", ...MAHJONG_FORMATS];
const DAY_MS = 86400000;
const PICK_STORAGE = "pending-board-game";
const CREATE_NAVIGATION_FAILED_MESSAGE =
  "约局已创建成功，但页面跳转失败，请点击「重新进入约局」继续。";

function localDate(offsetDays = 0): string {
  return new Date(Date.now() + 8 * 3600000 + offsetDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function newPickFlowId(): string {
  return `pf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function removePendingPick() {
  try {
    wx.removeStorageSync(PICK_STORAGE);
  } catch {
    // The cache is advisory; a storage failure must never block session cleanup.
  }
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
    formatIndex: 1,
    minDate: localDate(0),
    storeIdParam: "",
  };
}

definePage({
  data: {
    ...blankDraftData(),
    formats: MAHJONG_FORMAT_OPTIONS,
    draftEditable: false,
    detailLoading: false,
    detailReady: false,
    detailFailed: false,
    detailError: "",
    loginRequired: false,
    loginOpening: false,
    sessionUnavailable: false,
    createCompleted: false,
    navigationFailed: false,
    storeLoadFailed: false,
    storePreselectMissing: false,
    storeChoiceMissing: false,
  },
  detailLoaded: false,
  storesLoaded: false,
  storeSelectionSource: "none" as StoreSelectionSource,
  chosenStoreId: "",
  draftOwner: "",
  draftEpoch: 0,
  loginRequested: false,
  hadOwner: false,
  initSeq: 0,
  storesRequestSeq: 0,
  detailRequestSeq: 0,
  mutationSeq: 0,
  mutationPending: false,
  createUncertain: false,
  createdActiveId: "",
  createdSessionToken: "",
  createdSessionVersion: 0,
  navigationDeferred: false,
  navigationPending: false,
  navigationSeq: 0,
  pickFlowId: "",
  routePrefill: null as RoutePrefill | null,
  onLoad(options: Record<string, string | undefined>) {
    const id = options.id ?? "";
    const kind = options.kind === "mahjong" ? "mahjong" : "board";
    const boardGameName = options.boardGameName
      ? decodeURIComponent(options.boardGameName)
      : "";
    this.routePrefill = {
      editingId: id,
      kind,
      storeIdParam: options.storeId ?? "",
      boardGameId: options.boardGameId ?? "",
      boardGameName,
    };
    this.chosenStoreId = options.storeId ?? "";
    this.storeSelectionSource = options.storeId ? "route" : "none";
    this.pickFlowId = newPickFlowId();
    this.setData({
      editingId: id,
      kind,
      storeIdParam: options.storeId ?? "",
      boardGameId: options.boardGameId ?? "",
      boardGameName,
    });
  },
  onUnload() {
    this.createdActiveId = "";
    this.createdSessionToken = "";
    this.createdSessionVersion = 0;
    this.navigationDeferred = false;
    this.navigationPending = false;
    this.navigationSeq += 1;
    this.createUncertain = false;
    removePendingPick();
  },
  onShow() {
    if (this.data.loginOpening) this.setData({ loginOpening: false });
    void this.init();
  },
  clearSession() {
    this.draftEpoch += 1;
    this.storesRequestSeq += 1;
    this.detailRequestSeq += 1;
    this.mutationSeq += 1;
    this.mutationPending = false;
    this.createUncertain = false;
    this.navigationSeq += 1;
    this.createdActiveId = "";
    this.createdSessionToken = "";
    this.createdSessionVersion = 0;
    this.navigationDeferred = false;
    this.navigationPending = false;
    this.detailLoaded = false;
    this.storesLoaded = false;
    this.storeSelectionSource = "none";
    this.chosenStoreId = "";
    this.draftOwner = "";
    this.loginRequested = false;
    removePendingPick();
    if (this.disposed) return;
    this.setData({
      ...blankDraftData(),
      draftEditable: false,
      detailLoading: false,
      detailReady: false,
      detailFailed: false,
      detailError: "",
      loginRequired: true,
      loginOpening: false,
      sessionUnavailable: false,
      createCompleted: false,
      navigationFailed: false,
      storeLoadFailed: false,
      storePreselectMissing: false,
      storeChoiceMissing: false,
      busy: false,
      error: "登录已过期，请重新登录",
    });
  },
  requestLogin() {
    if (this.loginRequested || this.data.loginOpening) return;
    this.loginRequested = true;
    this.openLogin();
  },
  openLogin() {
    this.setData({ loginOpening: true });
    try {
      wx.navigateTo({
        url: "/pages/login/index",
        fail: () => {
          if (!this.disposed) this.setData({ loginOpening: false });
        },
      });
    } catch {
      if (!this.disposed) this.setData({ loginOpening: false });
    }
  },
  relogin() {
    if (this.disposed || !this.data.loginRequired || this.data.loginOpening)
      return;
    this.loginRequested = true;
    this.openLogin();
  },
  handleSessionUnavailable() {
    if (this.disposed) return;
    if (this.createdActiveId) {
      this.handleCreatedSessionUnavailable();
      return;
    }
    if (this.mutationPending && !this.data.editingId)
      this.createUncertain = true;
    const uncertain =
      this.createUncertain || (this.mutationPending && !this.data.editingId);
    this.setData({
      draftEditable: false,
      loginRequired: false,
      loginOpening: false,
      sessionUnavailable: true,
      error: uncertain
        ? `${SESSION_UNAVAILABLE_MESSAGE} 若创建请求已提交，请先到「我的约局」核对是否已创建，避免重复创建。`
        : SESSION_UNAVAILABLE_MESSAGE,
      detailLoading: false,
    });
  },
  handleCreatedSessionUnavailable() {
    if (this.disposed || !this.createdActiveId) return;
    this.navigationDeferred = true;
    this.setData({
      draftEditable: false,
      loginRequired: false,
      loginOpening: false,
      sessionUnavailable: true,
      navigationFailed: false,
      error: "约局已创建成功，但登录状态暂时无法读取，请恢复后重试进入约局。",
      detailLoading: false,
    });
  },
  createdSessionState() {
    if (
      !this.createdActiveId ||
      !this.createdSessionToken ||
      this.draftOwner !== this.createdSessionToken
    )
      return "changed" as const;
    return sessionBoundState(
      this.createdSessionToken,
      this.createdSessionVersion,
    );
  },
  clearCreatedState() {
    this.createdActiveId = "";
    this.createdSessionToken = "";
    this.createdSessionVersion = 0;
    this.navigationDeferred = false;
    this.navigationPending = false;
    this.navigationSeq += 1;
    if (this.disposed) return;
    this.setData({ createCompleted: false, navigationFailed: false });
  },
  invalidateChangedCreation() {
    if (this.disposed) return;
    if (this.draftOwner === this.createdSessionToken) {
      this.clearSession();
      return;
    }
    this.clearCreatedState();
  },
  retrySession() {
    if (this.disposed) return;
    return this.init();
  },
  canEditDraft() {
    return (
      this.data.draftEditable && (!this.data.editingId || this.data.detailReady)
    );
  },
  initSessionState(epoch: number, owner: string, initId: number) {
    if (
      this.disposed ||
      epoch !== this.draftEpoch ||
      owner !== this.draftOwner ||
      initId !== this.initSeq
    )
      return "stale" as const;
    const session = readSession();
    if (session.status === "unavailable") return "unavailable" as const;
    if (session.status !== "authenticated" || session.token !== owner)
      return "changed" as const;
    return "current" as const;
  },
  mutationSessionState(epoch: number, owner: string) {
    if (this.disposed || epoch !== this.draftEpoch || this.draftOwner !== owner)
      return "stale" as const;
    const session = readSession();
    if (session.status === "unavailable") return "unavailable" as const;
    if (session.status !== "authenticated" || session.token !== owner)
      return "changed" as const;
    return "current" as const;
  },
  settleStaleInit(epoch: number, owner: string, initId: number) {
    const state = this.initSessionState(epoch, owner, initId);
    if (state === "current") return false;
    if (state === "unavailable") {
      this.handleSessionUnavailable();
      return true;
    }
    if (state === "changed") this.clearSession();
    return true;
  },
  async init(options: { preserveError?: boolean } = {}) {
    const initId = ++this.initSeq;
    // Invalidate any detail request from the previous init before waiting on
    // the new store request, so an old response cannot unlock this init.
    this.detailRequestSeq += 1;
    const session = readSession();
    if (session.status === "unavailable") {
      this.handleSessionUnavailable();
      return;
    }
    const sessionToken =
      session.status === "authenticated" ? session.token : "";
    if (!sessionToken) {
      if (this.draftOwner) this.clearSession();
      this.setData({
        draftEditable: false,
        loginRequired: true,
        sessionUnavailable: false,
      });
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
      if (this.hadOwner) {
        // Any content in the unowned state belongs to no valid session.
        this.setData({
          ...blankDraftData(),
          detailLoading: false,
          detailReady: false,
          detailFailed: false,
          detailError: "",
        });
        this.detailLoaded = false;
        this.storesLoaded = false;
        this.pickFlowId = newPickFlowId();
        removePendingPick();
      } else if (this.routePrefill) {
        this.setData({
          ...blankDraftData(),
          ...this.routePrefill,
          detailLoading: false,
          detailReady: false,
          detailFailed: false,
          detailError: "",
        });
      }
      this.draftOwner = sessionToken;
      this.hadOwner = true;
    }
    if (this.createdActiveId) {
      this.setData({
        sessionUnavailable: false,
        loginRequired: false,
        loginOpening: false,
        error: "",
      });
      if (this.navigationPending) {
        this.navigationDeferred = false;
        return;
      }
      if (this.navigationDeferred || this.data.navigationFailed) {
        this.navigateToCreated(this.createdActiveId);
      }
      return;
    }
    const epoch = this.draftEpoch;
    const editing = !!this.data.editingId && !this.detailLoaded;
    this.setData({
      draftEditable: true,
      loginRequired: false,
      loginOpening: false,
      sessionUnavailable: false,
      ...(options.preserveError
        ? {}
        : {
            error:
              this.createdActiveId && this.data.navigationFailed
                ? CREATE_NAVIGATION_FAILED_MESSAGE
                : this.createUncertain && !this.data.editingId
                  ? "上次约局创建结果暂不确定，请先到「我的约局」核对是否已创建，避免重复创建。"
                  : "",
          }),
      ...(editing
        ? {
            detailLoading: true,
            detailReady: false,
            detailFailed: false,
            detailError: "",
          }
        : {}),
    });
    if (this.canEditDraft()) this.takePickedGame();
    try {
      await this.loadStores();
      if (this.settleStaleInit(epoch, sessionToken, initId)) return;
      if (editing) {
        await this.loadActive(initId);
        if (this.settleStaleInit(epoch, sessionToken, initId)) return;
      }
    } catch (error) {
      if (this.settleStaleInit(epoch, sessionToken, initId)) return;
      const message =
        (error instanceof Error && error.message) || "加载失败，请重试";
      this.setData({
        error: message,
        ...(!this.storesLoaded ? { storeLoadFailed: true } : {}),
        ...(editing
          ? {
              detailLoading: false,
              detailReady: false,
              detailFailed: true,
              detailError: message,
            }
          : {}),
      });
    }
  },
  takePickedGame() {
    let raw = "";
    try {
      raw = wx.getStorageSync<string>(PICK_STORAGE) ?? "";
    } catch {
      return;
    }
    if (!raw) return;
    removePendingPick();
    let picked: PickedBoardGame | null = null;
    try {
      picked = JSON.parse(raw) as PickedBoardGame;
    } catch {
      return;
    }
    const owner = currentSessionMarker();
    if (
      !picked?.id ||
      !this.canEditDraft() ||
      !owner ||
      picked.owner !== owner ||
      picked.source !== this.pickFlowId
    )
      return;
    this.pickFlowId = newPickFlowId();
    this.setData({
      boardGameId: picked.id,
      boardGameName: picked.name ?? "",
      boardGameCover: picked.coverUrl ?? "",
    });
  },
  chooseGame() {
    if (!this.canEditDraft()) return;
    this.pickFlowId = newPickFlowId();
    removePendingPick();
    const storeId = this.data.stores[this.data.storeIndex]?.id ?? "";
    wx.navigateTo({
      url: `/pages/games/index?pick=1&storeId=${encodeURIComponent(storeId)}&pickSource=${encodeURIComponent(this.pickFlowId)}`,
    });
  },
  clearGame() {
    if (!this.canEditDraft()) return;
    this.setData({ boardGameId: "", boardGameName: "", boardGameCover: "" });
  },
  async loadStores() {
    const requestId = ++this.storesRequestSeq;
    const epoch = this.draftEpoch;
    const owner = this.draftOwner;
    if (!this.disposed) this.setData({ storeLoadFailed: false });
    const { trpgStores } = await graphql(StoresDocument);
    const session = readSession();
    if (
      this.disposed ||
      epoch !== this.draftEpoch ||
      owner !== this.draftOwner ||
      session.status !== "authenticated" ||
      session.token !== owner ||
      requestId !== this.storesRequestSeq
    )
      return;
    const stores = [
      { id: "", name: "不指定门店" },
      ...trpgStores.map((store) => ({ id: store.id, name: store.name })),
    ];
    if (this.data.editingId) {
      const editingStoreId = this.storesLoaded
        ? (this.data.stores[this.data.storeIndex]?.id ?? "")
        : this.data.storeIdParam;
      const state = resolveStoreSelection({
        stores,
        editingId: this.data.editingId,
        editingStoreId,
        storeIdParam: this.data.storeIdParam,
        chosenStoreId: this.chosenStoreId,
        source: this.storeSelectionSource,
        storesLoaded: true,
        storeLoadFailed: false,
      });
      this.storesLoaded = true;
      this.setData({
        stores,
        storeIndex: state.storeIndex,
        storeLoadFailed: false,
      });
      return;
    }
    const state = resolveStoreSelection({
      stores,
      editingId: "",
      editingStoreId: "",
      storeIdParam: this.data.storeIdParam,
      chosenStoreId: this.chosenStoreId,
      source: this.storeSelectionSource,
      storesLoaded: true,
      storeLoadFailed: false,
    });
    if (state.preselectMissing && this.storeSelectionSource === "route") {
      this.storeSelectionSource = "invalid-route";
      this.chosenStoreId = "";
    } else if (state.choiceMissing && this.storeSelectionSource === "manual") {
      this.storeSelectionSource = "invalid-manual";
      this.chosenStoreId = "";
    }
    this.storesLoaded = true;
    this.setData({
      stores,
      storeIndex: state.storeIndex,
      storeLoadFailed: false,
      storePreselectMissing: state.preselectMissing,
      storeChoiceMissing: state.choiceMissing,
      ...(state.error ? { error: state.error } : {}),
    });
  },
  async loadActive(initId?: number) {
    const initSequence = initId ?? this.initSeq;
    const requestId = ++this.detailRequestSeq;
    const epoch = this.draftEpoch;
    const owner = this.draftOwner;
    const id = this.data.editingId;
    const isCurrent = () => {
      if (this.data.editingId !== id || requestId !== this.detailRequestSeq)
        return false;
      const state = this.initSessionState(epoch, owner, initSequence);
      if (state === "unavailable") {
        this.handleSessionUnavailable();
        return false;
      }
      return state === "current";
    };
    try {
      const { active } = await graphql(ActiveDocument, {
        id,
      });
      if (!isCurrent()) return;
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
        time: active.time ?? "",
        maxPlayers: String(active.maxPlayers),
        storeIndex: Math.max(0, storeIndex),
        formatIndex:
          active.kind === "mahjong"
            ? MAHJONG_FORMATS.indexOf(active.format ?? "") + 1
            : 0,
        detailLoading: false,
        detailReady: true,
        detailFailed: false,
        detailError: "",
        error: "",
      });
    } catch (error) {
      if (!isCurrent()) return;
      const message =
        (error instanceof Error && error.message) || "约局详情加载失败";
      this.setData({
        detailLoading: false,
        detailReady: false,
        detailFailed: true,
        detailError: message,
      });
      throw error;
    }
  },
  retryDetail() {
    if (this.disposed || this.data.detailLoading) return;
    this.detailLoaded = false;
    this.setData({
      detailFailed: false,
      detailError: "",
      detailReady: false,
      error: "",
    });
    return this.init();
  },
  pickKind(e: WechatMiniprogram.TouchEvent<object, object, { kind?: Kind }>) {
    if (!this.canEditDraft() || this.data.editingId) return;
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
    if (!this.canEditDraft()) return;
    const key = e.currentTarget.dataset.key;
    if (key === "storeIndex") {
      const rawStoreIndex = e.detail.value;
      const storeIndex =
        typeof rawStoreIndex === "number"
          ? rawStoreIndex
          : typeof rawStoreIndex === "string" && rawStoreIndex.trim() !== ""
            ? Number(rawStoreIndex)
            : Number.NaN;
      if (
        !Number.isInteger(storeIndex) ||
        storeIndex < 0 ||
        storeIndex >= this.data.stores.length
      ) {
        this.setData({ error: "门店选择无效，请重新选择门店" });
        return;
      }
      const chosenStoreId = this.data.stores[storeIndex]?.id ?? "";
      const hadStoreIssue =
        this.data.storePreselectMissing ||
        this.data.storeChoiceMissing ||
        this.data.storeLoadFailed;
      this.storeSelectionSource = chosenStoreId ? "manual" : "none";
      this.chosenStoreId = chosenStoreId;
      this.setData({
        storeIndex,
        storePreselectMissing: false,
        storeChoiceMissing: false,
        storeLoadFailed: false,
        ...(hadStoreIssue ? { error: "" } : {}),
      });
    }
    if (key === "formatIndex")
      this.setData({ formatIndex: Number(e.detail.value) });
    if (key === "date") this.setData({ date: String(e.detail.value) });
    if (key === "time") this.setData({ time: String(e.detail.value) });
  },
  chooseNoStore() {
    if (this.disposed || this.data.editingId || !this.canEditDraft()) return;
    this.storeSelectionSource = "none";
    this.chosenStoreId = "";
    this.setData({
      storeIndex: 0,
      storePreselectMissing: false,
      storeChoiceMissing: false,
      storeLoadFailed: false,
      error: "",
    });
  },
  field(
    e: WechatMiniprogram.Input & {
      currentTarget: { dataset: { key: string } };
    },
  ) {
    if (!this.canEditDraft()) return;
    const key = e.currentTarget.dataset.key;
    if (key === "title") this.setData({ title: e.detail.value });
    if (key === "content") this.setData({ content: e.detail.value });
    if (key === "maxPlayers") this.setData({ maxPlayers: e.detail.value });
  },
  handleCreatedActive(
    activeId: string,
    sessionToken: string,
    sessionVersion: number,
    epoch: number,
    owner: string,
  ) {
    if (this.disposed || epoch !== this.draftEpoch || this.draftOwner !== owner)
      return;
    if (sessionToken !== owner) {
      this.clearSession();
      return;
    }
    const state = sessionBoundState(sessionToken, sessionVersion);
    if (state === "changed") {
      this.clearSession();
      return;
    }
    this.createUncertain = false;
    this.createdActiveId = activeId;
    this.createdSessionToken = sessionToken;
    this.createdSessionVersion = sessionVersion;
    this.setData({
      createCompleted: true,
      navigationFailed: false,
      draftEditable: false,
    });
    if (state === "unavailable") {
      this.handleCreatedSessionUnavailable();
      return;
    }
    this.navigateToCreated(activeId);
  },
  navigateToCreated(activeId: string) {
    if (this.disposed || !activeId || activeId !== this.createdActiveId) return;
    if (this.navigationPending) return;
    const sessionState = this.createdSessionState();
    if (sessionState === "changed") {
      this.invalidateChangedCreation();
      return;
    }
    if (sessionState === "unavailable") {
      this.handleCreatedSessionUnavailable();
      return;
    }
    const navigationId = ++this.navigationSeq;
    const epoch = this.draftEpoch;
    const owner = this.draftOwner;
    this.navigationPending = true;
    this.navigationDeferred = false;
    this.setData({
      navigationFailed: false,
      sessionUnavailable: false,
      error: "",
    });
    const handleSuccess = () => {
      if (
        this.disposed ||
        navigationId !== this.navigationSeq ||
        epoch !== this.draftEpoch ||
        this.draftOwner !== owner ||
        this.createdActiveId !== activeId
      )
        return;
      if (this.createdSessionState() === "changed") {
        this.invalidateChangedCreation();
        return;
      }
      this.navigationPending = false;
      this.navigationDeferred = false;
    };
    const handleFailure = () => {
      if (
        this.disposed ||
        navigationId !== this.navigationSeq ||
        epoch !== this.draftEpoch ||
        this.draftOwner !== owner ||
        this.createdActiveId !== activeId
      )
        return;
      this.navigationPending = false;
      const failureState = this.createdSessionState();
      if (failureState === "unavailable") {
        this.handleCreatedSessionUnavailable();
        return;
      }
      if (failureState === "changed") {
        this.invalidateChangedCreation();
        return;
      }
      this.navigationDeferred = false;
      this.setData({
        navigationFailed: true,
        error: CREATE_NAVIGATION_FAILED_MESSAGE,
      });
    };
    try {
      wx.redirectTo({
        url: `/pages/active/index?id=${encodeURIComponent(activeId)}`,
        success: handleSuccess,
        fail: handleFailure,
      });
    } catch {
      handleFailure();
    }
  },
  retryNavigation() {
    if (this.disposed || !this.createdActiveId) return;
    if (this.navigationPending) {
      const state = this.createdSessionState();
      if (state === "unavailable") this.handleCreatedSessionUnavailable();
      else if (state === "changed") this.invalidateChangedCreation();
      else this.navigationDeferred = false;
      return;
    }
    if (!this.data.navigationFailed && !this.navigationDeferred) {
      const state = this.createdSessionState();
      if (state === "unavailable") this.handleCreatedSessionUnavailable();
      else if (state === "changed") this.invalidateChangedCreation();
      return;
    }
    this.navigateToCreated(this.createdActiveId);
  },
  submit() {
    if (this.mutationPending || this.data.busy || this.createdActiveId) return;
    const session = readSession();
    if (session.status === "unavailable") {
      this.handleSessionUnavailable();
      return;
    }
    const sessionToken =
      session.status === "authenticated" ? session.token : "";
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
      void this.init({ preserveError: true });
      return;
    }
    if (
      this.data.editingId &&
      (!this.detailLoaded || !this.data.detailReady || this.data.detailLoading)
    ) {
      this.setData({
        error: this.data.detailLoading
          ? "正在加载约局详情，请稍候"
          : this.data.detailError || "约局详情尚未加载成功，请重试",
      });
      return;
    }
    const d = this.data;
    const storeSelection = resolveStoreSelection({
      stores: d.stores,
      editingId: d.editingId,
      editingStoreId: d.stores[d.storeIndex]?.id ?? d.storeIdParam,
      storeIdParam: d.storeIdParam,
      chosenStoreId: this.chosenStoreId,
      source: this.storeSelectionSource,
      storesLoaded: this.storesLoaded,
      storeLoadFailed: d.storeLoadFailed,
    });
    if (!d.editingId && storeSelection.error) {
      this.setData({
        storePreselectMissing: storeSelection.preselectMissing,
        storeChoiceMissing: storeSelection.choiceMissing,
        error: storeSelection.error,
      });
      return;
    }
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
    const selectedFormat =
      d.kind === "mahjong" ? d.formats[d.formatIndex] : undefined;
    const format = selectedFormat === "未设置" ? undefined : selectedFormat;
    if (d.kind === "mahjong" && !format) {
      this.setData({ error: "请选择东风或半庄后再提交" });
      return;
    }
    const store = d.stores[d.storeIndex];
    const editingId = d.editingId;
    const kind = d.kind;
    const boardGameId = kind === "board" ? d.boardGameId : "";
    const storeId = store?.id;
    const date = d.date;
    const time = d.time;
    const epoch = this.draftEpoch;
    const owner = this.draftOwner;
    if (!editingId) this.createUncertain = false;
    this.mutationPending = true;
    const mutationId = ++this.mutationSeq;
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
        const state = this.mutationSessionState(epoch, owner);
        if (state === "current") {
          wx.navigateBack();
        } else if (state === "changed") {
          this.clearSession();
        } else if (state === "unavailable") {
          this.handleSessionUnavailable();
        }
        return;
      }
      const { data, session } = await graphqlWithSession(CreateActiveDocument, {
        input: {
          title,
          kind,
          format,
          ...(boardGameId ? { boardGameId } : {}),
          storeId: storeId || undefined,
          date,
          time: time || undefined,
          maxPlayers,
          content: content || undefined,
        },
      });
      this.handleCreatedActive(
        data.createActive.id,
        session.token,
        session.version,
        epoch,
        owner,
      );
    })()
      .catch((error: unknown) => {
        const state = this.mutationSessionState(epoch, owner);
        if (state === "stale") return;
        if (state === "unavailable") {
          this.handleSessionUnavailable();
          return;
        }
        if (state === "changed") {
          this.clearSession();
          return;
        }
        if (!editingId) this.createUncertain = true;
        const message =
          (error instanceof Error && error.message) || "操作失败，请重试";
        this.setData({
          error: editingId
            ? message
            : `${message} 请先到「我的约局」核对是否已创建，避免重复提交。`,
        });
      })
      .finally(() => {
        if (mutationId !== this.mutationSeq) return;
        this.mutationPending = false;
        if (this.disposed) return;
        if (this.createdActiveId) {
          const state = this.createdSessionState();
          if (state === "unavailable") {
            this.handleCreatedSessionUnavailable();
          } else if (state === "changed") {
            this.invalidateChangedCreation();
          } else if (this.navigationPending) {
            this.navigationDeferred = false;
          } else if (this.navigationDeferred) {
            this.navigateToCreated(this.createdActiveId);
          }
        } else {
          const state = this.mutationSessionState(epoch, owner);
          if (state === "unavailable") {
            this.handleSessionUnavailable();
          } else if (state === "changed") {
            this.clearSession();
          }
        }
        this.setData({ busy: false });
      });
  },
  cancel() {
    wx.navigateBack();
  },
});
