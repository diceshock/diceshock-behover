import { CDN_BASE } from "@/shared/utils/cfImage";

type CoverContent = {
  sch_cover_url?: unknown;
  eng_cover_url?: unknown;
};

/**
 * Scraped gstone covers are stored in R2 as gstone-images/<gstone id>.jpg.
 * Return their public CDN URL so clients do not depend on the gstone OSS host.
 */
export function boardGameCoverUrl(
  content: unknown,
  gstoneId?: unknown,
): string | null {
  if (
    typeof gstoneId === "number" &&
    Number.isSafeInteger(gstoneId) &&
    gstoneId > 0
  ) {
    return new URL(`gstone-images/${gstoneId}.jpg`, CDN_BASE).href;
  }
  if (!content || typeof content !== "object") return null;
  const col = content as CoverContent;
  if (typeof col.sch_cover_url === "string" && col.sch_cover_url)
    return col.sch_cover_url;
  if (typeof col.eng_cover_url === "string" && col.eng_cover_url)
    return col.eng_cover_url;
  return null;
}
