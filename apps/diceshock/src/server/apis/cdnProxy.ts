import type { Context } from "hono";
import type { HonoCtxEnv } from "@/shared/types";
import { boardGameSourceCoverUrl } from "../utils/boardGameCover";

const GSTONE_MIRROR_KEY = /^gstone-images\/([1-9]\d{0,9})\.jpg$/;
const MAX_GSTONE_COVER_BYTES = 10 * 1024 * 1024;
const ACTIVE_COVER_CONTENT_SQL = `SELECT CAST(content AS TEXT) AS content
  FROM board_games_table
  WHERE gstone_id = ? AND removeDate = 0
  LIMIT 1`;
const HISTORICAL_COVER_CONTENT_SQL = `SELECT CAST(content AS TEXT) AS content
  FROM board_games_table
  WHERE gstone_id = ? AND removeDate > 0
  ORDER BY removeDate DESC
  LIMIT 1`;

function assetHeaders(contentType: string): Headers {
  const headers = new Headers();
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Content-Type", contentType);
  return headers;
}

async function readLimitedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<ArrayBuffer | null> {
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  const buffer = new ArrayBuffer(total);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

async function coverContent(
  c: Context<HonoCtxEnv>,
  sql: string,
  gstoneId: number,
): Promise<unknown> {
  const row = await c.env.DB.prepare(sql)
    .bind(gstoneId)
    .first<{ content?: unknown }>();
  // CAST(content AS TEXT) returns the JSON text from the original blob.
  if (typeof row?.content !== "string" || !row.content) return null;
  try {
    return JSON.parse(row.content);
  } catch {
    return null;
  }
}

async function cacheMissingGstoneCover(
  c: Context<HonoCtxEnv>,
  key: string,
  gstoneId: number,
): Promise<Response | null> {
  // Prefer the current row, but keep historical activities/details working
  // when their older, removed board-game row has no R2 mirror yet.
  const sourceUrl =
    boardGameSourceCoverUrl(
      await coverContent(c, ACTIVE_COVER_CONTENT_SQL, gstoneId),
    ) ??
    boardGameSourceCoverUrl(
      await coverContent(c, HISTORICAL_COVER_CONTENT_SQL, gstoneId),
    );
  if (!sourceUrl) return null;

  let upstream: Response;
  try {
    upstream = await fetch(sourceUrl, { redirect: "error" });
  } catch {
    return null;
  }
  if (!upstream.ok) return null;
  const contentType =
    upstream.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (!contentType.startsWith("image/")) return null;

  const contentLength = Number(upstream.headers.get("content-length"));
  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_GSTONE_COVER_BYTES
  ) {
    if (upstream.body) await upstream.body.cancel().catch(() => {});
    return null;
  }
  const bytes = await readLimitedBytes(upstream.body, MAX_GSTONE_COVER_BYTES);
  if (!bytes) return null;
  try {
    await c.env.R2.put(key, bytes, { httpMetadata: { contentType } });
  } catch {
    // Serve the fetched cover even if this cache fill cannot be persisted.
  }
  return new Response(bytes, { headers: assetHeaders(contentType) });
}

/**
 * Serve R2 assets through the Worker at /cdn/* so Chinese users
 * can reach them via the Caddy proxy (same-origin, no CORS needed).
 */
export async function cdnProxy(c: Context<HonoCtxEnv>) {
  const key = c.req.path.replace(/^\/cdn\//, "");
  if (!key) return c.text("Not found", 404);

  const obj = await c.env.R2.get(key);
  if (!obj) {
    const mirror = GSTONE_MIRROR_KEY.exec(key);
    if (mirror) {
      const filled = await cacheMissingGstoneCover(c, key, Number(mirror[1]));
      if (filled) return filled;
    }
    return c.text("Not found", 404);
  }

  const ct = obj.httpMetadata?.contentType || guessContentType(key);
  const headers = assetHeaders(ct);

  if (obj.httpMetadata?.contentEncoding) {
    headers.set("Content-Encoding", obj.httpMetadata.contentEncoding);
  }

  return new Response(obj.body, { headers });
}

function guessContentType(key: string): string {
  const ext = key.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "webp":
      return "image/webp";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    case "avif":
      return "image/avif";
    case "woff2":
      return "font/woff2";
    case "woff":
      return "font/woff";
    case "ttf":
      return "font/ttf";
    case "otf":
      return "font/otf";
    case "css":
      return "text/css";
    case "js":
      return "application/javascript";
    case "json":
      return "application/json";
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    default:
      return "application/octet-stream";
  }
}
