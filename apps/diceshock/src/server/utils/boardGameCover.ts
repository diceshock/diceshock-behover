const GSTONE_IMAGE_HOST = "oss.gstonegames.com";
const GSTONE_MIRROR_PREFIX = "/cdn/gstone-images/";
const PRODUCTION_CDN_HOST = "diceshock.com";

type CoverContent = {
  sch_cover_url?: unknown;
  eng_cover_url?: unknown;
};

export const BOARD_GAME_COVER_VERSION_PATTERN = /^[0-9a-f]{8}$/;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function normalizedSourceUrl(sourceUrl: string): string {
  try {
    return new URL(sourceUrl).toString();
  } catch {
    return sourceUrl;
  }
}

/** Cover URL as stored in the original gstone payload. */
export function boardGameContentCoverUrl(content: unknown): string | null {
  if (!content || typeof content !== "object") return null;
  const col = content as CoverContent;
  return nonEmptyString(col.sch_cover_url) ?? nonEmptyString(col.eng_cover_url);
}

/** Stable cache version for a source cover URL; changes when the source changes. */
export function boardGameCoverVersion(sourceUrl: string): string {
  const normalized = normalizedSourceUrl(sourceUrl);
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Normalize the configured public origin used in GraphQL cover URLs. */
export function boardGameCoverOrigin(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.origin : "";
  } catch {
    return "";
  }
}

function trustedCdnUrl(raw: string, origin: unknown): string | null {
  const originBase = boardGameCoverOrigin(origin);
  if (raw.startsWith("/cdn/")) {
    try {
      const url = new URL(raw, "https://cdn.invalid");
      if (!url.pathname.startsWith("/cdn/")) return null;
      return `${originBase}${url.pathname}${url.search}`;
    } catch {
      return null;
    }
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !url.pathname.startsWith("/cdn/"))
      return null;
    const trustedHosts = new Set([PRODUCTION_CDN_HOST]);
    if (originBase) trustedHosts.add(new URL(originBase).host);
    if (!trustedHosts.has(url.host)) return null;
    return `${originBase || url.origin}${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/**
 * The scraped gstone covers were mirrored to R2 under gstone-images/<id>.jpg.
 * Resolve them through our Worker's /cdn route so WeChat does not depend on
 * gstone's OSS host being in the mini-program downloadFile allowlist. Published
 * mini-program versions pass coverUrl directly to <image>, so resolvers include
 * the environment's public origin while newer clients can still resolve it.
 */
export function boardGameCoverUrl(
  content: unknown,
  gstoneId?: unknown,
  origin?: unknown,
): string | null {
  const source = boardGameContentCoverUrl(content);
  if (
    typeof gstoneId === "number" &&
    Number.isSafeInteger(gstoneId) &&
    gstoneId > 0
  ) {
    if (source) {
      const existingCdn = trustedCdnUrl(source, origin);
      if (existingCdn) return existingCdn;
    }
    const version = source ? boardGameCoverVersion(source) : "";
    const path = `${GSTONE_MIRROR_PREFIX}${gstoneId}.jpg${version ? `?v=${version}` : ""}`;
    const base = boardGameCoverOrigin(origin);
    return base ? `${base}${path}` : path;
  }
  if (source) {
    const existingCdn = trustedCdnUrl(source, origin);
    if (existingCdn) return existingCdn;
  }
  return source;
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
