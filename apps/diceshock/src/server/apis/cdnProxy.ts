import type { Context } from "hono";
import type { HonoCtxEnv } from "@/shared/types";
import { detectCompleteBitmapType } from "../utils/bitmapIntegrity";
import {
  BOARD_GAME_COVER_VERSION_PATTERN,
  boardGameCoverVersion,
  boardGameSourceCoverUrl,
} from "../utils/boardGameCover";

const GSTONE_MIRROR_KEY = /^gstone-images\/([1-9]\d{0,9})\.jpg$/;
const MAX_GSTONE_COVER_BYTES = 10 * 1024 * 1024;
export const GSTONE_COVER_FETCH_TIMEOUT_MS = 5_000;
const PRODUCTION_AUTH_ORIGIN = "https://diceshock.com";
const PREVIEW_KEY_PREFIX = "preview/";
const SOURCE_BITMAP_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const SERVABLE_BITMAP_TYPES = new Set([
  ...SOURCE_BITMAP_TYPES,
  "image/gif",
  "image/avif",
]);
const ACTIVE_COVER_CONTENT_SQL = `SELECT CAST(content AS TEXT) AS content
  FROM board_games_table
  WHERE gstone_id = ? AND removeDate = 0`;
const HISTORICAL_COVER_CONTENT_SQL = `SELECT CAST(content AS TEXT) AS content
  FROM board_games_table
  WHERE gstone_id = ? AND removeDate > 0
  ORDER BY removeDate DESC`;

type CoverFields = {
  content?: unknown;
};

function assetHeaders(contentType: string, cacheable = true): Headers {
  const headers = new Headers();
  headers.set(
    "Cache-Control",
    cacheable ? "public, max-age=31536000, immutable" : "no-store",
  );
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Content-Type", contentType);
  return headers;
}

function coverStorageKey(c: Context<HonoCtxEnv>, key: string): string {
  // Preview has its own D1 but shares the production R2 bucket. Keep preview
  // cache writes under a separate prefix so they cannot overwrite prod covers.
  try {
    if (new URL(c.env.AUTH_URL).origin === PRODUCTION_AUTH_ORIGIN) return key;
  } catch {
    // Missing/invalid AUTH_URL is treated as non-production.
  }
  return `${PREVIEW_KEY_PREFIX}${key}`;
}

async function readLimitedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
): Promise<ArrayBuffer | null> {
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted) return null;
      const { done, value } = await reader.read();
      if (signal.aborted) return null;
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
    signal.removeEventListener("abort", onAbort);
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

async function coverRows(
  c: Context<HonoCtxEnv>,
  sql: string,
  gstoneId: number,
): Promise<CoverFields[]> {
  const result = await c.env.DB.prepare(sql).bind(gstoneId).all<CoverFields>();
  return result.results ?? [];
}

function sourceFromCoverRows(rows: CoverFields[]): string | null {
  for (const row of rows) {
    if (typeof row.content !== "string" || !row.content) continue;
    try {
      // Parse each legacy row independently so one malformed JSON value cannot
      // fail the whole fallback chain (and hides older usable covers).
      const source = boardGameSourceCoverUrl(JSON.parse(row.content));
      if (source) return source;
    } catch {
      // Ignore this row and keep looking for a usable cover.
    }
  }
  return null;
}

async function currentCoverSource(
  c: Context<HonoCtxEnv>,
  gstoneId: number,
): Promise<string | null> {
  const activeSource = sourceFromCoverRows(
    await coverRows(c, ACTIVE_COVER_CONTENT_SQL, gstoneId),
  );
  if (activeSource) return activeSource;
  // Old sync batches can leave several historical rows; skip rows without a
  // usable cover instead of only checking the most recent one.
  return sourceFromCoverRows(
    await coverRows(c, HISTORICAL_COVER_CONTENT_SQL, gstoneId),
  );
}

async function currentCoverSourceSafe(
  c: Context<HonoCtxEnv>,
  gstoneId: number,
): Promise<string | null> {
  try {
    return await currentCoverSource(c, gstoneId);
  } catch {
    // Existing R2 mirrors must remain available when D1 is unavailable.
    return null;
  }
}

type SourceImage = { bytes: ArrayBuffer; contentType: string };
type StoredAsset = Awaited<ReturnType<HonoCtxEnv["Bindings"]["R2"]["get"]>>;

function normalizeContentType(value: string | null | undefined): string {
  return value?.split(";")[0]?.trim().toLowerCase() ?? "";
}

async function loadSourceImage(
  sourceUrl: string,
  signal: AbortSignal,
): Promise<SourceImage | null> {
  let upstream: Response;
  try {
    // workerd only supports "follow" and "manual" for redirect mode.
    upstream = await fetch(sourceUrl, { redirect: "manual", signal });
  } catch {
    return null;
  }
  if (signal.aborted) {
    if (upstream.body) await upstream.body.cancel().catch(() => {});
    return null;
  }
  // Accept only a complete 200 image; reject redirects, 206 partial responses,
  // and error statuses before writing anything to the permanent mirror.
  if (upstream.status !== 200) {
    if (upstream.body) await upstream.body.cancel().catch(() => {});
    return null;
  }
  const contentType = normalizeContentType(
    upstream.headers.get("content-type"),
  );
  if (!SOURCE_BITMAP_TYPES.has(contentType)) {
    if (upstream.body) await upstream.body.cancel().catch(() => {});
    return null;
  }

  const lengthHeader = upstream.headers.get("content-length");
  const contentLength = lengthHeader === null ? null : Number(lengthHeader);
  if (
    contentLength !== null &&
    Number.isFinite(contentLength) &&
    contentLength > MAX_GSTONE_COVER_BYTES
  ) {
    if (upstream.body) await upstream.body.cancel().catch(() => {});
    return null;
  }
  const bytes = await readLimitedBytes(
    upstream.body,
    MAX_GSTONE_COVER_BYTES,
    signal,
  );
  if (!bytes || signal.aborted) return null;
  if (
    contentLength !== null &&
    Number.isFinite(contentLength) &&
    bytes.byteLength !== contentLength
  )
    return null;
  const detectedType = detectCompleteBitmapType(bytes);
  if (!detectedType || detectedType !== contentType) return null;
  return { bytes, contentType: detectedType };
}

async function fetchSourceImage(
  sourceUrl: string,
): Promise<SourceImage | null> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    GSTONE_COVER_FETCH_TIMEOUT_MS,
  );
  try {
    return await Promise.race([
      loadSourceImage(sourceUrl, controller.signal),
      new Promise<null>((resolve) => {
        if (controller.signal.aborted) {
          resolve(null);
          return;
        }
        controller.signal.addEventListener("abort", () => resolve(null), {
          once: true,
        });
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

async function putAndServe(
  c: Context<HonoCtxEnv>,
  storageKey: string,
  image: SourceImage,
  version: string,
  cacheable: boolean,
  existing: StoredAsset,
): Promise<Response> {
  let committed = false;
  try {
    const onlyIf = new Headers();
    if (existing) {
      onlyIf.set("If-Match", existing.httpEtag);
    } else {
      onlyIf.set("If-None-Match", "*");
    }
    const stored = await c.env.R2.put(storageKey, image.bytes, {
      httpMetadata: { contentType: image.contentType },
      customMetadata: { coverVersion: version },
      onlyIf,
    });
    committed = stored !== null;
  } catch {
    // Serve the fetched cover even if this cache fill cannot be persisted.
  }
  return new Response(image.bytes, {
    headers: assetHeaders(image.contentType, cacheable && committed),
  });
}

function requestedCoverVersion(c: Context<HonoCtxEnv>): string | null {
  try {
    const value = new URL(c.req.url).searchParams.get("v");
    return value && BOARD_GAME_COVER_VERSION_PATTERN.test(value) ? value : null;
  } catch {
    return null;
  }
}

function serveStoredAsset(
  obj: StoredAsset,
  contentType: string,
  cacheable: boolean,
): Response | null {
  if (!obj) return null;
  const headers = assetHeaders(contentType, cacheable);
  if (obj.httpMetadata?.contentEncoding) {
    headers.set("Content-Encoding", obj.httpMetadata.contentEncoding);
  }
  return new Response(obj.body, { headers });
}

/**
 * Serve R2 assets through the Worker at /cdn/* so Chinese users
 * can reach them via the Caddy proxy (same-origin, no CORS needed).
 */
export async function cdnProxy(c: Context<HonoCtxEnv>) {
  const key = c.req.path.replace(/^\/cdn\//, "");
  if (!key) return c.text("Not found", 404);

  const mirror = GSTONE_MIRROR_KEY.exec(key);
  if (!mirror) {
    // Only gstone covers have preview/version logic. Avatars, uploads, fonts
    // and all other R2 assets keep their original keys and immutable caching.
    const stored = await c.env.R2.get(key);
    return (
      serveStoredAsset(
        stored,
        stored?.httpMetadata?.contentType || guessContentType(key),
        true,
      ) ?? c.text("Not found", 404)
    );
  }

  const requestedVersion = requestedCoverVersion(c);
  const storageKey = coverStorageKey(c, key);
  const obj = await c.env.R2.get(storageKey);
  if (obj) {
    const objectVersion = obj.customMetadata?.coverVersion;
    if (requestedVersion && objectVersion !== requestedVersion) {
      const sourceUrl = await currentCoverSourceSafe(c, Number(mirror[1]));
      if (sourceUrl && boardGameCoverVersion(sourceUrl) === requestedVersion) {
        const image = await fetchSourceImage(sourceUrl);
        if (image) {
          return putAndServe(c, storageKey, image, requestedVersion, true, obj);
        }
      }
    }

    const rawContentType =
      obj.httpMetadata?.contentType || guessContentType(key);
    const contentType = normalizeContentType(rawContentType);
    if (!SERVABLE_BITMAP_TYPES.has(contentType)) {
      if (obj.body) await obj.body.cancel().catch(() => {});
      return c.text("Not found", 404);
    }
    const cacheable = requestedVersion
      ? objectVersion === requestedVersion
      : true;
    return (
      serveStoredAsset(obj, contentType, cacheable) ?? c.text("Not found", 404)
    );
  }

  const sourceUrl = await currentCoverSourceSafe(c, Number(mirror[1]));
  if (sourceUrl) {
    const image = await fetchSourceImage(sourceUrl);
    if (image) {
      const version = boardGameCoverVersion(sourceUrl);
      return putAndServe(
        c,
        storageKey,
        image,
        version,
        !requestedVersion || requestedVersion === version,
        null,
      );
    }
  }
  return c.text("Not found", 404);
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
