import type { Context } from "hono";
import type { HonoCtxEnv } from "@/shared/types";
import { detectDecodableBitmapType } from "../utils/bitmapIntegrity";
import {
  BOARD_GAME_COVER_VERSION_PATTERN,
  boardGameCoverVersion,
  boardGameSourceCoverUrl,
} from "../utils/boardGameCover";

const GSTONE_MIRROR_KEY = /^gstone-images\/([1-9]\d{0,9})\.jpg$/;
const MAX_GSTONE_COVER_BYTES = 10 * 1024 * 1024;
export const GSTONE_COVER_FETCH_TIMEOUT_MS = 5_000;
export const GSTONE_COVER_QUEUE_TIMEOUT_MS = 30_000;
export const GSTONE_COVER_WRITE_TIMEOUT_MS = 5_000;
const PRODUCTION_AUTH_ORIGIN = "https://diceshock.com";
const PREVIEW_KEY_PREFIX = "preview/";
const VERSIONED_COVER_KEY_PREFIX = "gstone-images/versions";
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

function coverVersionStorageKey(
  c: Context<HonoCtxEnv>,
  gstoneId: number,
  version: string,
): string {
  return coverStorageKey(
    c,
    `${VERSIONED_COVER_KEY_PREFIX}/${gstoneId}/${version}.jpg`,
  );
}

function coverVersionPrefix(c: Context<HonoCtxEnv>, gstoneId: number): string {
  return coverStorageKey(c, `${VERSIONED_COVER_KEY_PREFIX}/${gstoneId}/`);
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

function coverSourcesFromRows(rows: CoverFields[]): string[] {
  const sources: string[] = [];
  for (const row of rows) {
    if (typeof row.content !== "string" || !row.content) continue;
    try {
      // Parse each legacy row independently so one malformed JSON value cannot
      // fail the whole fallback chain (and hides older usable covers).
      const source = boardGameSourceCoverUrl(JSON.parse(row.content));
      if (source) sources.push(source);
    } catch {
      // Ignore this row and keep looking for a usable cover.
    }
  }
  return sources;
}

function sourceFromCoverRows(rows: CoverFields[]): string | null {
  return coverSourcesFromRows(rows)[0] ?? null;
}

function sourceForVersionFromRows(
  rows: CoverFields[],
  version: string,
): string | null {
  return (
    coverSourcesFromRows(rows).find(
      (source) => boardGameCoverVersion(source) === version,
    ) ?? null
  );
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

async function historicalCoverSourceSafe(
  c: Context<HonoCtxEnv>,
  gstoneId: number,
  version: string,
): Promise<string | null> {
  try {
    return sourceForVersionFromRows(
      await coverRows(c, HISTORICAL_COVER_CONTENT_SQL, gstoneId),
      version,
    );
  } catch {
    return null;
  }
}

type SourceImage = { bytes: ArrayBuffer; contentType: string };
type StoredAsset = Awaited<ReturnType<HonoCtxEnv["Bindings"]["R2"]["get"]>>;
// Fetching, reading and decoding one cover at a time bounds buffered input and
// decoded pixels per Worker isolate. Waiters leave the queue on timeout abort.
const MAX_CONCURRENT_SOURCE_LOADS = 1;
let activeSourceLoads = 0;
const sourceLoadWaiters: Array<() => void> = [];
let coverWritePending = false;

function tryAcquireCoverWrite(): boolean {
  if (coverWritePending) return false;
  coverWritePending = true;
  return true;
}

function releaseCoverWrite(): void {
  coverWritePending = false;
}

function acquireSourceLoad(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (activeSourceLoads < MAX_CONCURRENT_SOURCE_LOADS) {
    activeSourceLoads += 1;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let grant = () => {};
    const onAbort = () => {
      const index = sourceLoadWaiters.indexOf(grant);
      if (index !== -1) sourceLoadWaiters.splice(index, 1);
      resolve(false);
    };
    grant = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    };
    sourceLoadWaiters.push(grant);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function releaseSourceLoad(): void {
  const next = sourceLoadWaiters.shift();
  if (next) next();
  else activeSourceLoads -= 1;
}

function normalizeContentType(value: string | null | undefined): string {
  return value?.split(";")[0]?.trim().toLowerCase() ?? "";
}

async function loadSourceImage(
  sourceUrl: string,
  signal: AbortSignal,
  onDecodeStart?: () => void,
): Promise<SourceImage | null> {
  let upstream: Response;
  try {
    // workerd only supports "follow" and "manual" for redirect mode.
    upstream = await fetch(sourceUrl, {
      redirect: "manual",
      signal,
      headers: { "Accept-Encoding": "identity" },
    });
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
  const contentEncoding = (upstream.headers.get("content-encoding") ?? "")
    .trim()
    .toLowerCase();
  const encoded = contentEncoding !== "" && contentEncoding !== "identity";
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
    !encoded &&
    contentLength !== null &&
    Number.isFinite(contentLength) &&
    bytes.byteLength !== contentLength
  )
    return null;
  if (signal.aborted) return null;
  onDecodeStart?.();
  const detectedType = await detectDecodableBitmapType(bytes);
  if (!detectedType || detectedType !== contentType || signal.aborted)
    return null;
  return { bytes, contentType: detectedType };
}

type FetchedCover =
  | { kind: "image"; image: SourceImage; release: () => void }
  | { kind: "stored"; response: Response };

async function fillCoverFromSource(
  c: Context<HonoCtxEnv>,
  sourceUrl: string,
  targetKey: string,
  expectedVersion: string,
  cacheable: boolean,
): Promise<FetchedCover | null> {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseSourceLoad();
  };
  const queueController = new AbortController();
  const queueTimeout = setTimeout(
    () => queueController.abort(),
    GSTONE_COVER_QUEUE_TIMEOUT_MS,
  );
  let acquired = false;
  try {
    acquired = await acquireSourceLoad(queueController.signal);
  } finally {
    clearTimeout(queueTimeout);
  }
  if (!acquired) return null;
  if (queueController.signal.aborted) {
    release();
    return null;
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    GSTONE_COVER_FETCH_TIMEOUT_MS,
  );
  let phase: "loading" | "decoding" | "done" = "loading";
  let handedOff = false;
  let cleanupAbort = () => {};
  try {
    let resolveAbort: (value: null) => void = () => {};
    const aborted = new Promise<null>((resolve) => {
      resolveAbort = resolve;
    });
    const onAbort = () => {
      if (!handedOff && phase === "loading") release();
      resolveAbort(null);
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    cleanupAbort = () =>
      controller.signal.removeEventListener("abort", onAbort);
    try {
      const recheck = c.env.R2.get(targetKey)
        .then((object) => {
          if (object && controller.signal.aborted) {
            void discardObjectBody(object);
          }
          return object;
        })
        .catch(() => null);
      const existing = await Promise.race([recheck, aborted]);
      if (controller.signal.aborted) {
        await discardObjectBody(existing);
        return null;
      }
      if (existing) {
        if (existing.customMetadata?.coverVersion === expectedVersion) {
          const response = await serveMirrorAsset(
            existing,
            targetKey,
            cacheable,
          );
          if (response) {
            release();
            return { kind: "stored", response };
          }
        } else if (existing.body) {
          await existing.body.cancel().catch(() => {});
        }
      }
    } catch {
      // Rechecking the target is an optimization; a transient read failure
      // falls through to the source fetch while still holding the slot.
    }
    if (controller.signal.aborted) {
      release();
      return null;
    }
    const task = loadSourceImage(sourceUrl, controller.signal, () => {
      phase = "decoding";
    });
    const settled = task.then(
      (image) => {
        if (!image || controller.signal.aborted) {
          release();
          return null;
        }
        phase = "done";
        handedOff = true;
        return image;
      },
      () => {
        release();
        return null;
      },
    );
    const result = await Promise.race([settled, aborted]);
    if (!result) return null;
    return { kind: "image", image: result, release };
  } finally {
    clearTimeout(timeout);
    controller.abort();
    cleanupAbort();
  }
}

async function putAndServe(
  c: Context<HonoCtxEnv>,
  storageKey: string,
  image: SourceImage,
  version: string,
  cacheable: boolean,
  release: () => void,
): Promise<Response> {
  let committed = false;
  try {
    if (tryAcquireCoverWrite()) {
      let putOutcome: Promise<void>;
      try {
        putOutcome = c.env.R2.put(storageKey, image.bytes, {
          httpMetadata: { contentType: image.contentType },
          customMetadata: { coverVersion: version },
          onlyIf: new Headers({ "If-None-Match": "*" }),
        })
          .then(
            (stored) => {
              committed = stored !== null;
            },
            () => {},
          )
          .finally(() => {
            releaseCoverWrite();
          });
      } catch {
        releaseCoverWrite();
        putOutcome = Promise.resolve();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        putOutcome,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, GSTONE_COVER_WRITE_TIMEOUT_MS);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
  } finally {
    release();
  }
  return new Response(image.bytes, {
    headers: assetHeaders(image.contentType, cacheable && committed),
  });
}

async function fillCoverResponse(
  c: Context<HonoCtxEnv>,
  sourceUrl: string,
  targetKey: string,
  version: string,
  cacheable: boolean,
): Promise<Response | null> {
  const fetched = await fillCoverFromSource(
    c,
    sourceUrl,
    targetKey,
    version,
    cacheable,
  );
  if (!fetched) return null;
  if (fetched.kind === "stored") return fetched.response;
  return putAndServe(
    c,
    targetKey,
    fetched.image,
    version,
    cacheable,
    fetched.release,
  );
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

async function serveMirrorAsset(
  obj: StoredAsset,
  key: string,
  cacheable: boolean,
): Promise<Response | null> {
  if (!obj) return null;
  const rawContentType = obj.httpMetadata?.contentType || guessContentType(key);
  const contentType = normalizeContentType(rawContentType);
  if (!SERVABLE_BITMAP_TYPES.has(contentType)) {
    if (obj.body) await obj.body.cancel().catch(() => {});
    return null;
  }
  return serveStoredAsset(obj, contentType, cacheable);
}

async function discardObjectBody(obj: StoredAsset): Promise<void> {
  if (obj?.body) await obj.body.cancel().catch(() => {});
}

async function serveCurrentVersionedMirror(
  c: Context<HonoCtxEnv>,
  gstoneId: number,
  version: string,
): Promise<Response | null> {
  const key = coverVersionStorageKey(c, gstoneId, version);
  let obj: StoredAsset;
  try {
    obj = await c.env.R2.get(key);
  } catch {
    return null;
  }
  if (!obj) return null;
  if (obj.customMetadata?.coverVersion !== version) {
    if (obj.body) await obj.body.cancel().catch(() => {});
    return null;
  }
  return serveMirrorAsset(obj, key, false);
}

async function serveRecentVersionedMirror(
  c: Context<HonoCtxEnv>,
  gstoneId: number,
): Promise<Response | null> {
  try {
    const listed = await c.env.R2.list({
      prefix: coverVersionPrefix(c, gstoneId),
      limit: 1000,
    });
    const candidates = [...listed.objects].sort((left, right) => {
      const leftTime =
        left.uploaded instanceof Date ? left.uploaded.getTime() : 0;
      const rightTime =
        right.uploaded instanceof Date ? right.uploaded.getTime() : 0;
      return rightTime - leftTime;
    });
    for (const candidate of candidates) {
      const obj = await c.env.R2.get(candidate.key);
      if (!obj) continue;
      const version = obj.customMetadata?.coverVersion;
      if (!version || !BOARD_GAME_COVER_VERSION_PATTERN.test(version)) {
        if (obj.body) await obj.body.cancel().catch(() => {});
        continue;
      }
      const response = await serveMirrorAsset(obj, candidate.key, false);
      if (response) return response;
    }
  } catch {
    // A failed fallback lookup must not hide an existing base mirror.
  }
  return null;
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

  const gstoneId = Number(mirror[1]);
  const requestedVersion = requestedCoverVersion(c);
  const storageKey = coverStorageKey(c, key);

  if (requestedVersion) {
    const versionedKey = coverVersionStorageKey(c, gstoneId, requestedVersion);
    let versioned: StoredAsset = null;
    try {
      versioned = await c.env.R2.get(versionedKey);
    } catch {
      // A failed optional version-cache read must still allow base fallback.
    }
    if (versioned) {
      if (versioned.customMetadata?.coverVersion === requestedVersion) {
        return (
          (await serveMirrorAsset(versioned, versionedKey, true)) ??
          c.text("Not found", 404)
        );
      }
      if (versioned.body) await versioned.body.cancel().catch(() => {});
    }
  }

  const obj = await c.env.R2.get(storageKey);
  if (obj) {
    const objectVersion = obj.customMetadata?.coverVersion;
    if (requestedVersion && objectVersion !== requestedVersion) {
      // The base mirror is only a last-resort response. Release its body when
      // a versioned source or fallback mirror wins this request.
      const returnWithoutBase = async (response: Response) => {
        await discardObjectBody(obj);
        return response;
      };
      const sourceUrl = await currentCoverSourceSafe(c, gstoneId);
      let attemptedSource: string | null = null;
      let historicalChecked = false;
      if (sourceUrl) {
        const currentVersion = boardGameCoverVersion(sourceUrl);
        if (currentVersion === requestedVersion) {
          attemptedSource = sourceUrl;
          const response = await fillCoverResponse(
            c,
            sourceUrl,
            coverVersionStorageKey(c, gstoneId, requestedVersion),
            requestedVersion,
            true,
          );
          if (response) return returnWithoutBase(response);
        } else {
          historicalChecked = true;
          const historicalUrl = await historicalCoverSourceSafe(
            c,
            gstoneId,
            requestedVersion,
          );
          if (historicalUrl && historicalUrl !== sourceUrl) {
            const response = await fillCoverResponse(
              c,
              historicalUrl,
              coverVersionStorageKey(c, gstoneId, requestedVersion),
              requestedVersion,
              true,
            );
            if (response) return returnWithoutBase(response);
          }
          const currentMirror = await serveCurrentVersionedMirror(
            c,
            gstoneId,
            currentVersion,
          );
          if (currentMirror) return returnWithoutBase(currentMirror);
        }
      }
      if (!historicalChecked) {
        const historicalUrl = await historicalCoverSourceSafe(
          c,
          gstoneId,
          requestedVersion,
        );
        if (historicalUrl && historicalUrl !== attemptedSource) {
          const response = await fillCoverResponse(
            c,
            historicalUrl,
            coverVersionStorageKey(c, gstoneId, requestedVersion),
            requestedVersion,
            true,
          );
          if (response) return returnWithoutBase(response);
        }
      }
      const recentMirror = await serveRecentVersionedMirror(c, gstoneId);
      if (recentMirror) return returnWithoutBase(recentMirror);
    }

    const cacheable = requestedVersion
      ? objectVersion === requestedVersion
      : true;
    return (
      (await serveMirrorAsset(obj, key, cacheable)) ?? c.text("Not found", 404)
    );
  }

  const sourceUrl = await currentCoverSourceSafe(c, gstoneId);
  let currentAttempted = false;
  let historicalChecked = false;
  if (sourceUrl) {
    const version = boardGameCoverVersion(sourceUrl);
    if (requestedVersion && requestedVersion !== version) {
      historicalChecked = true;
      const historicalUrl = await historicalCoverSourceSafe(
        c,
        gstoneId,
        requestedVersion,
      );
      if (historicalUrl && historicalUrl !== sourceUrl) {
        const response = await fillCoverResponse(
          c,
          historicalUrl,
          coverVersionStorageKey(c, gstoneId, requestedVersion),
          requestedVersion,
          true,
        );
        if (response) return response;
      }
    }
    if (!requestedVersion || requestedVersion !== version) {
      const currentMirror = await serveCurrentVersionedMirror(
        c,
        gstoneId,
        version,
      );
      if (currentMirror) return currentMirror;
    }
    currentAttempted = true;
    const targetKey = requestedVersion
      ? coverVersionStorageKey(c, gstoneId, version)
      : storageKey;
    const response = await fillCoverResponse(
      c,
      sourceUrl,
      targetKey,
      version,
      !requestedVersion || requestedVersion === version,
    );
    if (response) return response;
  }
  if (requestedVersion && !historicalChecked) {
    const historicalUrl = await historicalCoverSourceSafe(
      c,
      gstoneId,
      requestedVersion,
    );
    if (historicalUrl && (!currentAttempted || historicalUrl !== sourceUrl)) {
      const response = await fillCoverResponse(
        c,
        historicalUrl,
        coverVersionStorageKey(c, gstoneId, requestedVersion),
        requestedVersion,
        true,
      );
      if (response) return response;
    }
  }
  const recentMirror = await serveRecentVersionedMirror(c, gstoneId);
  if (recentMirror) return recentMirror;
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
