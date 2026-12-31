import { useApolloClient } from "@apollo/client";
import {
  ArrowsClockwiseIcon,
  CheckIcon,
  WarningIcon,
} from "@phosphor-icons/react/dist/ssr";
import { useCallback, useEffect, useState } from "react";
import {
  SyncOwnedBoardGamesDocument,
  useGetOwnedBoardGameCountQuery,
  WakeOwnedBoardGamesDocument,
} from "@/client/graphql/__generated__";

const PAGE_SIZE = 20;
const MAX_PAGES = 100;

export default function InventoryManagementCard() {
  const [count, setCount] = useState<{
    current?: number;
    removed?: number;
  }>({});

  const { data: countData, refetch } = useGetOwnedBoardGameCountQuery();
  const client = useApolloClient();

  useEffect(() => {
    if (countData?.ownedBoardGameCount) {
      setCount({
        current: countData.ownedBoardGameCount.current,
        removed: countData.ownedBoardGameCount.removed,
      });
    }
  }, [countData]);

  const fetch = useCallback(async () => {
    refetch();
  }, [refetch]);

  const [synced, setSynced] = useState<{
    syncing: boolean;
    clean?: number;
    fetched?: number;
    error?: string;
    menuSynced?: boolean;
    menuError?: string;
  }>({ syncing: false });

  const sync = useCallback(async () => {
    if (synced.syncing) return;

    try {
      setSynced({ syncing: true });
      const date = new Date().toISOString();
      let fetched = 0;
      let completed = false;

      for (let pageFrom = 0; pageFrom < MAX_PAGES; pageFrom += PAGE_SIZE) {
        const pageTo = Math.min(pageFrom + PAGE_SIZE, MAX_PAGES);
        const { data } = await client.mutate({
          mutation: SyncOwnedBoardGamesDocument,
          variables: { pageFrom, pageTo, date },
        });
        const patch = data?.syncOwnedBoardGames;
        if (!patch?.success)
          throw new Error(patch?.message || "桌游同步失败，已保留现有桌游库");
        if (
          typeof patch.processed !== "number" ||
          !Number.isInteger(patch.processed) ||
          patch.processed < 0
        )
          throw new Error("桌游同步返回了无效数量，已保留现有桌游库");
        fetched += patch.processed;
        if (patch.processed === 0) {
          completed = true;
          break;
        }
        setSynced({ syncing: true, fetched });
      }
      if (!completed) throw new Error("桌游分页超过安全上限，已保留现有桌游库");

      const { data: wakeData } = await client.mutate({
        mutation: WakeOwnedBoardGamesDocument,
        variables: { date },
      });
      if (!wakeData?.wakeOwnedBoardGames?.success)
        throw new Error("清理过期桌游数据失败，请稍后重试");
      const clean = wakeData.wakeOwnedBoardGames.processed ?? undefined;

      let menuSynced = false;
      let menuError: string | undefined;
      try {
        const menuRes = await window.fetch("/wechat/menu", {
          method: "POST",
        });
        const menuData = (await menuRes.json()) as {
          success?: boolean;
          error?: string;
        };
        menuSynced = menuData.success === true;
        if (!menuSynced) menuError = menuData.error;
      } catch (e) {
        menuError = String(e);
      }

      setSynced({
        syncing: false,
        clean,
        fetched,
        menuSynced,
        menuError,
      });
      fetch();
    } catch (error) {
      setSynced({
        syncing: false,
        error: error instanceof Error ? error.message : "桌游同步失败",
      });
    }
  }, [fetch, synced.syncing, client]);

  useEffect(() => {
    fetch();
  }, [fetch]);

  const hasResults =
    synced.clean ||
    synced.fetched ||
    synced.error ||
    synced.menuSynced ||
    synced.menuError;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-medium">
            同步信息
            {count.current != null && (
              <span className="text-xs text-base-content/60 ml-2">
                {count.current}/{count.removed}
              </span>
            )}
          </p>
          <p className="text-xs text-base-content/60">同步库存、菜单等数据</p>
        </div>
        <button
          type="button"
          onClick={sync}
          disabled={synced.syncing}
          className="btn btn-sm btn-primary gap-1.5"
        >
          {synced.syncing ? (
            <span className="loading loading-spinner loading-xs" />
          ) : (
            <ArrowsClockwiseIcon className="size-4" />
          )}
          同步
        </button>
      </div>
      {hasResults && (
        <ul className="flex flex-col gap-1 text-xs pl-1">
          {synced.clean != null && synced.clean > 0 && (
            <li>
              <CheckIcon className="size-3.5 me-1.5 inline-block text-success" />
              清理了过期桌游数据 {synced.clean} 项
            </li>
          )}
          {synced.fetched != null && synced.fetched > 0 && (
            <li>
              <CheckIcon className="size-3.5 me-1.5 inline-block text-success" />
              刷新了 {synced.fetched} 项桌游数据
            </li>
          )}
          {synced.error && (
            <li>
              <WarningIcon className="size-3.5 me-1.5 inline-block text-error" />
              同步失败: {synced.error}
            </li>
          )}
          {synced.menuSynced && (
            <li>
              <CheckIcon className="size-3.5 me-1.5 inline-block text-success" />
              微信菜单已同步
            </li>
          )}
          {synced.menuError && (
            <li>
              <WarningIcon className="size-3.5 me-1.5 inline-block text-error" />
              菜单同步失败: {synced.menuError}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
