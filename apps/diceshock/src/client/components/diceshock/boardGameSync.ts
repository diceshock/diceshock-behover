export interface BoardGameSyncSnapshot {
  success: boolean;
  message: string | null;
  processed: number | null;
}

export interface BoardGameSyncApi {
  syncPage(input: {
    pageFrom: number;
    pageTo: number;
    date: string;
  }): Promise<BoardGameSyncSnapshot>;
  wake(date: string): Promise<BoardGameSyncSnapshot>;
}

export interface BoardGameSyncOutcome {
  fetched: number;
  wake: BoardGameSyncSnapshot;
}

const PAGE_SIZE = 20;
const MAX_PAGES = 100;

/**
 * Fetch owned games in page chunks and only activate (wake) the new batch
 * after every chunk succeeded and at least one game was fetched. Any failed
 * chunk aborts before wake so a partial fetch can never hide existing games.
 */
export async function runBoardGameSync(
  api: BoardGameSyncApi,
  onProgress?: (fetched: number) => void,
): Promise<BoardGameSyncOutcome> {
  const date = new Date().toISOString();
  let fetched = 0;
  let completed = false;
  for (let pageFrom = 0; pageFrom < MAX_PAGES; pageFrom += PAGE_SIZE) {
    const pageTo = Math.min(pageFrom + PAGE_SIZE, MAX_PAGES);
    const result = await api.syncPage({ pageFrom, pageTo, date });
    if (!result.success)
      throw new Error(result.message || "桌游同步失败，已保留现有桌游库");
    const count = result.processed;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0)
      throw new Error("桌游同步返回了无效的处理数量，已保留现有桌游库");
    if (count > 0) {
      fetched += count;
      onProgress?.(fetched);
    }
    if (result.message === "complete") {
      completed = true;
      break;
    }
    if (count === 0)
      throw new Error("桌游同步返回了空分页但未确认结束，已保留现有桌游库");
  }
  if (!completed)
    throw new Error("桌游分页超过安全上限，未能确认同步结束，已保留现有桌游库");
  if (fetched === 0) throw new Error("未获取到桌游数据，已保留现有桌游库");
  const wake = await api.wake(date);
  if (!wake.success)
    throw new Error(wake.message || "启用新桌游批次失败，已保留现有桌游库");
  return { fetched, wake };
}
