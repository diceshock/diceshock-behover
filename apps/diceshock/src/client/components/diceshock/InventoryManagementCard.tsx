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
import { runBoardGameSync } from "./boardGameSync";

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
    fetched?: number;
    error?: string;
    menuSynced?: boolean;
    menuError?: string;
  }>({ syncing: false });

  const sync = useCallback(async () => {
    if (synced.syncing) return;

    try {
      setSynced({ syncing: true });

      const outcome = await runBoardGameSync(
        {
          syncPage: async (variables) => {
            const { data } = await client.mutate({
              mutation: SyncOwnedBoardGamesDocument,
              variables,
            });
            return (
              data?.syncOwnedBoardGames ?? {
                success: false,
                message: "桌游同步未返回结果",
                processed: null,
              }
            );
          },
          wake: async (date) => {
            const { data } = await client.mutate({
              mutation: WakeOwnedBoardGamesDocument,
              variables: { date },
            });
            return (
              data?.wakeOwnedBoardGames ?? {
                success: false,
                message: "启用桌游批次未返回结果",
                processed: null,
              }
            );
          },
        },
        (fetched) => setSynced({ syncing: true, fetched }),
      );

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
        fetched: outcome.fetched,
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
    synced.fetched || synced.error || synced.menuSynced || synced.menuError;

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
          {synced.error && (
            <li>
              <WarningIcon className="size-3.5 me-1.5 inline-block text-error" />
              同步失败: {synced.error}
            </li>
          )}
          {synced.fetched != null && synced.fetched > 0 && (
            <li>
              <CheckIcon className="size-3.5 me-1.5 inline-block text-success" />
              爬取了 {synced.fetched} 项数据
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
