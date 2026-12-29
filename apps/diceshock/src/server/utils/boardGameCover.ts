const GSTONE_IMAGE_HOST = "oss.gstonegames.com";
const GSTONE_MIRROR_PREFIX = "/cdn/gstone-images/";

type CoverContent = {
  sch_cover_url?: unknown;
  eng_cover_url?: unknown;
};

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** Cover URL as stored in the original gstone payload. */
export function boardGameContentCoverUrl(content: unknown): string | null {
  if (!content || typeof content !== "object") return null;
  const col = content as CoverContent;
  return nonEmptyString(col.sch_cover_url) ?? nonEmptyString(col.eng_cover_url);
}

/**
 * The scraped gstone covers were mirrored to R2 under gstone-images/<id>.jpg.
 * Resolve them through our Worker's /cdn route so WeChat does not depend on
 * gstone's OSS host being in the mini-program downloadFile allowlist.
 */
export function boardGameCoverUrl(
  content: unknown,
  gstoneId?: unknown,
): string | null {
  if (
    typeof gstoneId === "number" &&
    Number.isSafeInteger(gstoneId) &&
    gstoneId > 0
  )
    return `${GSTONE_MIRROR_PREFIX}${gstoneId}.jpg`;
  return boardGameContentCoverUrl(content);
}

/**
 * Only the trusted gstone image host may be fetched by the server-side cache
 * fallback for a missing R2 mirror.
 */
export function boardGameSourceCoverUrl(content: unknown): string | null {
  const raw = boardGameContentCoverUrl(content);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname !== GSTONE_IMAGE_HOST)
      return null;
    return url.toString();
  } catch {
    return null;
  }
}
