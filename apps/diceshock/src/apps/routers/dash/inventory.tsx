import { useSession } from "@hono/auth-js/react";
import { TrashIcon } from "@phosphor-icons/react/dist/ssr";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useMsg } from "@/client/components/diceshock/Msg";
import {
  useDashBoardGamesSearchLazyQuery,
  useDashStoreInventoryQuery,
  useDashStoresQuery,
  useRemoveStoreInventoryMutation,
  useSetStoreInventoryModeMutation,
  useUpsertStoreInventoryMutation,
} from "@/client/graphql/__generated__";

export const Route = createFileRoute("/dash/inventory")({
  component: InventoryPage,
});

type InventoryStatus = "available" | "unavailable" | "damaged";
type InventoryFormStatus = InventoryStatus | "unknown";

function isInventoryStatus(value: string): value is InventoryStatus {
  return (
    value === "available" || value === "unavailable" || value === "damaged"
  );
}

function statusText(status: string): string {
  if (status === "available") return "可借";
  if (status === "unavailable") return "不可借";
  if (status === "damaged") return "损坏";
  return "状态异常";
}

function InventoryPage() {
  const msg = useMsg();
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === "admin";
  const [storeId, setStoreId] = useState("");
  const stores = useDashStoresQuery();
  const effectiveStore = storeId || (stores.data?.trpgStores?.[0]?.id ?? "");

  const inventory = useDashStoreInventoryQuery({
    variables: { storeId: effectiveStore },
    skip: !effectiveStore,
    fetchPolicy: "network-only",
  });

  const [search, setSearch] = useState("");
  const [gameId, setGameId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [status, setStatus] = useState<InventoryFormStatus>("available");
  const [editingId, setEditingId] = useState("");
  const [saving, setSaving] = useState(false);
  const [searchGames, { data: gameResults }] =
    useDashBoardGamesSearchLazyQuery();
  const [upsert] = useUpsertStoreInventoryMutation({
    refetchQueries: ["DashStoreInventory", "DashStores"],
  });
  const [remove] = useRemoveStoreInventoryMutation({
    refetchQueries: ["DashStoreInventory"],
  });
  const [setStoreInventoryMode] = useSetStoreInventoryModeMutation({
    refetchQueries: ["DashStores"],
  });

  type StoreOption = { id: string; name: string; inventoryMode: string };
  type GameOption = { id: string; schName: string | null };
  type InventoryRow = {
    id: string;
    quantity: number;
    status: string;
    notes: string | null;
    boardGame: {
      id: string;
      schName: string | null;
      coverUrl: string | null;
    } | null;
  };
  const storeList = (stores.data?.trpgStores ?? []) as StoreOption[];
  const gameList = (gameResults?.ownedBoardGames ?? []) as GameOption[];
  const rows = (inventory.data?.storeInventory ?? []) as InventoryRow[];
  const storeMode =
    storeList.find((store) => store.id === effectiveStore)?.inventoryMode ??
    "shared";

  function resetForm() {
    setEditingId("");
    setGameId("");
    setSearch("");
    setQuantity("1");
    setStatus("available");
  }

  async function restoreSharedLibrary() {
    if (!effectiveStore) return;
    if (!isAdmin) {
      msg.error("仅管理员可切换门店库存模式");
      return;
    }
    if (
      !window.confirm(
        "恢复共享桌游库？恢复后小程序会重新展示网页端全部桌游；当前门店库存清单为空。",
      )
    )
      return;
    try {
      await setStoreInventoryMode({
        variables: { storeId: effectiveStore, mode: "shared" },
      });
      msg.success("已恢复共享桌游库");
    } catch (error) {
      msg.error(error instanceof Error ? error.message : "恢复失败");
    }
  }

  async function enableManagedInventory() {
    if (!effectiveStore) return;
    if (!isAdmin) {
      msg.error("仅管理员可切换门店库存模式");
      return;
    }
    if (
      !window.confirm(
        "启用门店库存？启用后小程序只展示本店库存清单，未录入库存的桌游将暂时不显示。",
      )
    )
      return;
    try {
      await setStoreInventoryMode({
        variables: { storeId: effectiveStore, mode: "managed" },
      });
      msg.success("已启用门店库存");
    } catch (error) {
      msg.error(error instanceof Error ? error.message : "启用失败");
    }
  }

  async function runSearch() {
    try {
      await searchGames({
        variables: {
          input: {
            searchWords: search.trim() || undefined,
            pagination: { limit: 10 },
          },
        },
      });
    } catch (error) {
      msg.error(error instanceof Error ? error.message : "搜索失败");
    }
  }

  async function save() {
    if (saving) return;
    if (!effectiveStore || !gameId) {
      msg.error("请选择门店和桌游");
      return;
    }
    if (!isInventoryStatus(status)) {
      msg.error("请选择合法的库存状态");
      return;
    }
    setSaving(true);
    try {
      await upsert({
        variables: {
          input: {
            id: editingId || undefined,
            storeId: effectiveStore,
            boardGameId: gameId,
            quantity: Number(quantity) || 0,
            status,
          },
        },
      });
      msg.success("库存已保存");
      resetForm();
    } catch (error) {
      msg.error(error instanceof Error ? error.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function removeRow(id: string) {
    if (!window.confirm("删除这条库存记录？")) return;
    try {
      await remove({ variables: { id } });
      msg.success("已删除");
    } catch (error) {
      msg.error(error instanceof Error ? error.message : "删除失败");
    }
  }

  function editRow(row: InventoryRow) {
    setEditingId(row.id);
    setGameId(row.boardGame?.id ?? "");
    setQuantity(String(row.quantity));
    setStatus(isInventoryStatus(row.status) ? row.status : "unknown");
  }

  return (
    <main className="flex-1 min-h-0 flex flex-col gap-4 overflow-auto p-4 md:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">门店桌游库存</h1>
          <p className="mt-1 text-sm text-base-content/70">
            小程序桌游库按门店展示；共享模式展示网页端全部桌游，门店库存模式只展示本店清单。
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span>门店</span>
          <select
            className="select select-bordered select-sm"
            value={effectiveStore}
            disabled={saving}
            onChange={(event) => {
              if (saving) return;
              if (event.target.value === effectiveStore) return;
              resetForm();
              setStoreId(event.target.value);
            }}
          >
            {storeList.map((store) => (
              <option key={store.id} value={store.id}>
                {store.name}
              </option>
            ))}
          </select>
        </label>
      </header>

      <section className="rounded-box border border-base-300 bg-base-100 p-4 text-sm">
        {storeMode === "shared" ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p>
              当前门店使用共享桌游库，小程序展示网页端全部桌游；录入库存不会自动切换模式。
            </p>
            {isAdmin ? (
              <button
                type="button"
                className="btn btn-sm"
                disabled={saving}
                onClick={() => void enableManagedInventory()}
              >
                启用门店库存
              </button>
            ) : (
              <span className="text-xs text-base-content/60">
                仅管理员可启用门店库存
              </span>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p>
              当前门店使用门店库存清单：小程序只展示这里的可借桌游，空仓时不会回退到共享库。
            </p>
            {isAdmin && !inventory.loading && rows.length === 0 ? (
              <button
                type="button"
                className="btn btn-sm"
                disabled={saving}
                onClick={() => void restoreSharedLibrary()}
              >
                恢复共享桌游库
              </button>
            ) : !isAdmin && !inventory.loading && rows.length === 0 ? (
              <span className="text-xs text-base-content/60">
                仅管理员可恢复共享桌游库
              </span>
            ) : null}
          </div>
        )}
      </section>

      <section className="rounded-box border border-base-300 bg-base-100 p-4">
        <h2 className="mb-3 font-semibold">
          {editingId ? "修改库存" : "新增库存"}
        </h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex min-w-64 flex-1 flex-col gap-1 text-sm">
            <span>搜索桌游</span>
            <input
              className="input input-bordered input-sm"
              value={search}
              disabled={saving}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void runSearch();
              }}
              placeholder="输入名称后回车搜索"
            />
          </label>
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving}
            onClick={() => void runSearch()}
          >
            搜索
          </button>
          <label className="flex min-w-56 flex-col gap-1 text-sm">
            <span>选择桌游</span>
            <select
              className="select select-bordered select-sm"
              value={gameId}
              disabled={saving || !!editingId}
              onChange={(event) => setGameId(event.target.value)}
            >
              <option value="">请选择</option>
              {gameList.map((game) => (
                <option key={game.id} value={game.id}>
                  {game.schName}
                </option>
              ))}
              {editingId && gameId ? (
                <option value={gameId}>
                  {gameList.find((game) => game.id === gameId)?.schName ??
                    gameId}
                </option>
              ) : null}
            </select>
          </label>
          <label className="flex w-24 flex-col gap-1 text-sm">
            <span>数量</span>
            <input
              type="number"
              min={0}
              max={999}
              className="input input-bordered input-sm"
              value={quantity}
              disabled={saving}
              onChange={(event) => setQuantity(event.target.value)}
            />
          </label>
          <label className="flex w-32 flex-col gap-1 text-sm">
            <span>状态</span>
            <select
              className="select select-bordered select-sm"
              value={status}
              disabled={saving}
              onChange={(event) =>
                setStatus(event.target.value as InventoryFormStatus)
              }
            >
              {status === "unknown" ? (
                <option value="unknown" disabled>
                  状态异常，请选择
                </option>
              ) : null}
              <option value="available">可借</option>
              <option value="unavailable">不可借</option>
              <option value="damaged">损坏</option>
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? "保存中…" : editingId ? "保存修改" : "添加库存"}
          </button>
          {editingId ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={saving}
              onClick={resetForm}
            >
              取消
            </button>
          ) : null}
        </div>
      </section>

      <section className="rounded-box border border-base-300 bg-base-100">
        {inventory.loading ? (
          <p className="p-4 text-sm">正在加载…</p>
        ) : inventory.error ? (
          <p className="p-4 text-sm text-error">{inventory.error.message}</p>
        ) : rows.length === 0 ? (
          <p className="p-4 text-sm">这家店还没有库存记录。</p>
        ) : (
          <table className="table table-sm">
            <thead>
              <tr>
                <th>桌游</th>
                <th>数量</th>
                <th>状态</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>{row.boardGame?.schName ?? row.boardGame?.id}</td>
                  <td>{row.quantity}</td>
                  <td>{statusText(row.status)}</td>
                  <td className="text-right">
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      disabled={saving}
                      onClick={() => editRow(row)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost text-error"
                      disabled={saving}
                      onClick={() => void removeRow(row.id)}
                    >
                      <TrashIcon className="size-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
