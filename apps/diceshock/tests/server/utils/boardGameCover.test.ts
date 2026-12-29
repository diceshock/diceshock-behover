import { describe, expect, it } from "vitest";
import { boardGameCoverUrl } from "@/server/utils/boardGameCover";

const schCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/202104/sample.jpg";
const engCover =
  "https://oss.gstonegames.com/static/image/gameimgEh/202104/sample.jpg";

describe("boardGameCoverUrl", () => {
  it("returns the scraped R2 cover for a valid gstone id", () => {
    expect(
      boardGameCoverUrl(
        { sch_cover_url: schCover, eng_cover_url: engCover },
        645,
      ),
    ).toBe("https://assets.runespark.fun/gstone-images/645.jpg");
    expect(boardGameCoverUrl(null, 645)).toBe(
      "https://assets.runespark.fun/gstone-images/645.jpg",
    );
  });

  it("falls back to the stored cover when the gstone id is unusable", () => {
    expect(boardGameCoverUrl({ sch_cover_url: schCover })).toBe(schCover);
    expect(
      boardGameCoverUrl({ sch_cover_url: "", eng_cover_url: engCover }, 0),
    ).toBe(engCover);
    expect(boardGameCoverUrl({ sch_cover_url: schCover }, 1.5)).toBe(schCover);
    expect(
      boardGameCoverUrl(
        { sch_cover_url: schCover },
        Number.MAX_SAFE_INTEGER + 1,
      ),
    ).toBe(schCover);
  });

  it("returns null when no cover is available", () => {
    expect(boardGameCoverUrl(null)).toBeNull();
    expect(boardGameCoverUrl({}, null)).toBeNull();
  });
});
