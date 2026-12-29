import { describe, expect, it } from "vitest";
import {
  boardGameContentCoverUrl,
  boardGameCoverOrigin,
  boardGameCoverUrl,
  boardGameCoverVersion,
  boardGameSourceCoverUrl,
} from "@/server/utils/boardGameCover";

const schCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/202104/c_2382709149161_77c61c62.jpg";
const engCover =
  "https://oss.gstonegames.com/static/image/gameimgEh/20190814/1565839119890120231.jpg";

describe("boardGameCoverUrl", () => {
  it("uses the R2 mirror path for a valid gstone id", () => {
    expect(
      boardGameCoverUrl(
        { sch_cover_url: schCover, eng_cover_url: engCover },
        645,
      ),
    ).toBe(`/cdn/gstone-images/645.jpg?v=${boardGameCoverVersion(schCover)}`);
  });

  it("uses the mirror even when only an English cover exists", () => {
    expect(boardGameCoverUrl({ eng_cover_url: engCover }, 47852)).toBe(
      `/cdn/gstone-images/47852.jpg?v=${boardGameCoverVersion(engCover)}`,
    );
  });

  it("returns an unversioned mirror path when the row has no source cover", () => {
    expect(boardGameCoverUrl({}, 645)).toBe("/cdn/gstone-images/645.jpg");
    expect(boardGameCoverUrl(null, 645)).toBe("/cdn/gstone-images/645.jpg");
  });

  it("returns absolute mirror URLs for the configured public origin", () => {
    const version = boardGameCoverVersion(schCover);
    expect(
      boardGameCoverUrl(
        { sch_cover_url: schCover },
        645,
        "https://diceshock.com/console",
      ),
    ).toBe(`https://diceshock.com/cdn/gstone-images/645.jpg?v=${version}`);
    expect(
      boardGameCoverUrl(
        { sch_cover_url: schCover },
        645,
        "https://diceshock-behover-preview.hndppt.workers.dev/",
      ),
    ).toBe(
      `https://diceshock-behover-preview.hndppt.workers.dev/cdn/gstone-images/645.jpg?v=${version}`,
    );
    expect(boardGameCoverUrl({ eng_cover_url: engCover }, null, "https://diceshock.com")).toBe(
      engCover,
    );
  });

  it("ignores non-https or malformed public origins", () => {
    const relative = `/cdn/gstone-images/645.jpg?v=${boardGameCoverVersion(schCover)}`;
    expect(
      boardGameCoverUrl({ sch_cover_url: schCover }, 645, "http://diceshock.com"),
    ).toBe(relative);
    expect(
      boardGameCoverUrl(
        { sch_cover_url: schCover },
        645,
        "javascript:alert(1)",
      ),
    ).toBe(relative);
    expect(
      boardGameCoverUrl({ sch_cover_url: schCover }, 645, "not a url"),
    ).toBe(relative);
    expect(boardGameCoverOrigin("https://diceshock.com/a/b")).toBe(
      "https://diceshock.com",
    );
    expect(boardGameCoverOrigin("http://localhost:8787")).toBe("");
  });

  it("preserves existing trusted R2/CDN cover paths", () => {
    const existing = "https://diceshock.com/cdn/covers/board.jpg?v=2";
    expect(
      boardGameCoverUrl(
        { sch_cover_url: existing },
        645,
        "https://diceshock.com",
      ),
    ).toBe(existing);
    expect(
      boardGameCoverUrl(
        { sch_cover_url: existing },
        645,
        "https://diceshock-behover-preview.hndppt.workers.dev",
      ),
    ).toBe(
      "https://diceshock-behover-preview.hndppt.workers.dev/cdn/covers/board.jpg?v=2",
    );
    expect(boardGameCoverUrl({ sch_cover_url: existing }, 645)).toBe(existing);
    expect(
      boardGameCoverUrl(
        { sch_cover_url: "/cdn/covers/board.jpg?v=2" },
        645,
        "https://diceshock.com",
      ),
    ).toBe("https://diceshock.com/cdn/covers/board.jpg?v=2");
    expect(
      boardGameCoverUrl({ sch_cover_url: "/cdn/covers/board.jpg?v=2" }, 645),
    ).toBe("/cdn/covers/board.jpg?v=2");
    expect(
      boardGameCoverUrl(
        { sch_cover_url: existing },
        null,
        "https://diceshock.com",
      ),
    ).toBe(existing);
  });

  it("does not preserve an untrusted CDN-looking host", () => {
    const untrusted = "https://evil.test/cdn/covers/board.jpg";
    expect(boardGameCoverUrl({ sch_cover_url: untrusted }, 645)).toBe(
      `/cdn/gstone-images/645.jpg?v=${boardGameCoverVersion(untrusted)}`,
    );
  });

  it("changes the mirror version when the source URL changes", () => {
    expect(boardGameCoverVersion(schCover)).not.toBe(
      boardGameCoverVersion(`${schCover}?v=2`),
    );
    expect(boardGameCoverVersion(schCover)).toMatch(/^[0-9a-f]{8}$/);
  });

  it("normalizes Chinese, spaces, and default ports before hashing", () => {
    const raw = "https://oss.gstonegames.com/封 面.jpg";
    const normalized = new URL(raw).toString();
    expect(boardGameCoverVersion(raw)).toBe(
      boardGameCoverVersion(normalized),
    );
    expect(boardGameCoverVersion("https://oss.gstonegames.com:443/a.jpg")).toBe(
      boardGameCoverVersion("https://oss.gstonegames.com/a.jpg"),
    );
    expect(boardGameCoverUrl({ sch_cover_url: raw }, 645)).toBe(
      `/cdn/gstone-images/645.jpg?v=${boardGameCoverVersion(normalized)}`,
    );
  });

  it("falls back to the original content cover when there is no gstone id", () => {
    expect(boardGameCoverUrl({ eng_cover_url: engCover }, null)).toBe(engCover);
    expect(boardGameCoverUrl({ eng_cover_url: engCover })).toBe(engCover);
  });

  it("prefers the Chinese original cover, then the English one", () => {
    expect(
      boardGameCoverUrl(
        { sch_cover_url: schCover, eng_cover_url: engCover },
        undefined,
      ),
    ).toBe(schCover);
    expect(boardGameCoverUrl({ sch_cover_url: "", eng_cover_url: engCover })).toBe(
      engCover,
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "645", null])(
    "does not create a mirror path for invalid gstone id %s",
    (gstoneId) => {
      expect(boardGameCoverUrl({ eng_cover_url: engCover }, gstoneId)).toBe(
        engCover,
      );
    },
  );

  it("returns null for missing or malformed content", () => {
    expect(boardGameContentCoverUrl(null)).toBeNull();
    expect(boardGameContentCoverUrl("cover")).toBeNull();
    expect(boardGameContentCoverUrl({ sch_cover_url: "  " })).toBeNull();
  });
});

describe("boardGameSourceCoverUrl", () => {
  it("accepts only the trusted gstone image host over HTTPS", () => {
    expect(
      boardGameSourceCoverUrl({ sch_cover_url: `${schCover}?x=1` }),
    ).toBe(`${schCover}?x=1`);
    expect(
      boardGameSourceCoverUrl({
        sch_cover_url: "https://oss.gstonegames.com.evil.test/a.jpg",
        eng_cover_url: engCover,
      }),
    ).toBeNull();
    expect(
      boardGameSourceCoverUrl({ sch_cover_url: "http://oss.gstonegames.com/a.jpg" }),
    ).toBeNull();
    expect(
      boardGameSourceCoverUrl({ sch_cover_url: "javascript:alert(1)" }),
    ).toBeNull();
  });
});
