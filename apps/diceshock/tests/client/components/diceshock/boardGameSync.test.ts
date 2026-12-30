import { describe, expect, it, vi } from "vitest";
import { runBoardGameSync } from "@/client/components/diceshock/boardGameSync";

describe("board game sync client protocol", () => {
  it("uses one ISO date, 0-based half-open page windows, and wakes after the final empty chunk", async () => {
    const pages: Array<[number, number, string]> = [];
    const wakeDates: string[] = [];
    const progress: number[] = [];
    const outcome = await runBoardGameSync(
      {
        syncPage: async ({ pageFrom, pageTo, date }) => {
          pages.push([pageFrom, pageTo, date]);
          return {
            success: true,
            message: null,
            processed: pageFrom === 0 ? 20 : pageFrom === 20 ? 5 : 0,
          };
        },
        wake: async (date) => {
          wakeDates.push(date);
          return { success: true, message: null, processed: 25 };
        },
      },
      (fetched) => progress.push(fetched),
    );

    expect(pages.map(([from, to]) => [from, to])).toEqual([
      [0, 20],
      [20, 40],
      [40, 60],
    ]);
    const date = pages[0]?.[2] ?? "";
    expect(date).not.toBe("");
    expect(new Date(date).toISOString()).toBe(date);
    expect(new Set(pages.map(([, , value]) => value)).size).toBe(1);
    expect(wakeDates).toEqual([date]);
    expect(outcome.fetched).toBe(25);
    expect(progress).toEqual([20, 25]);
  });

  it("aborts without wake when a page request fails", async () => {
    const wake = vi.fn(async () => ({
      success: true,
      message: null,
      processed: null,
    }));
    await expect(
      runBoardGameSync({
        syncPage: async ({ pageFrom }) => {
          if (pageFrom === 0)
            return { success: true, message: null, processed: 20 };
          throw new Error("page failed");
        },
        wake,
      }),
    ).rejects.toThrow("page failed");
    expect(wake).not.toHaveBeenCalled();
  });

  it("aborts without wake when the server reports failure or returns no games", async () => {
    const wake = vi.fn(async () => ({
      success: true,
      message: null,
      processed: null,
    }));
    await expect(
      runBoardGameSync({
        syncPage: async () => ({
          success: true,
          message: null,
          processed: 0,
        }),
        wake,
      }),
    ).rejects.toThrow("未获取到桌游数据");
    expect(wake).not.toHaveBeenCalled();

    await expect(
      runBoardGameSync({
        syncPage: async () => ({
          success: false,
          message: "上游失败",
          processed: null,
        }),
        wake,
      }),
    ).rejects.toThrow("上游失败");
    expect(wake).not.toHaveBeenCalled();

  });

  it("rejects a missing processed count instead of treating it as an empty chunk", async () => {
    const wake = vi.fn(async () => ({
      success: true,
      message: null,
      processed: null,
    }));
    await expect(
      runBoardGameSync({
        syncPage: async () => ({
          success: true,
          message: null,
          processed: null,
        }),
        wake,
      }),
    ).rejects.toThrow("无效的处理数量");
    expect(wake).not.toHaveBeenCalled();
  });

  it("aborts without wake when the 100-page safety limit is reached without a terminal empty chunk", async () => {
    const wake = vi.fn(async () => ({
      success: true,
      message: null,
      processed: null,
    }));
    let calls = 0;
    await expect(
      runBoardGameSync({
        syncPage: async () => {
          calls += 1;
          return { success: true, message: null, processed: 20 };
        },
        wake,
      }),
    ).rejects.toThrow("安全上限");
    expect(calls).toBe(5);
    expect(wake).not.toHaveBeenCalled();
  });

  it("propagates wake failure to the admin", async () => {
    let calls = 0;
    await expect(
      runBoardGameSync({
        syncPage: async () => {
          calls += 1;
          return { success: true, message: null, processed: calls === 1 ? 1 : 0 };
        },
        wake: async () => ({
          success: false,
          message: "激活失败",
          processed: null,
        }),
      }),
    ).rejects.toThrow("激活失败");
  });
});
