import { DatabaseSync } from "node:sqlite";
import type { Context } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cdnProxy,
  GSTONE_COVER_FETCH_TIMEOUT_MS,
  GSTONE_COVER_QUEUE_TIMEOUT_MS,
  GSTONE_COVER_WRITE_TIMEOUT_MS,
} from "@/server/apis/cdnProxy";
import { boardGameCoverVersion } from "@/server/utils/boardGameCover";
import type { HonoCtxEnv } from "@/shared/types";
import {
  completeImageBytes,
  incompleteHeaderOnlyWebps,
  incompleteJpegMissingSecondQuantization,
  incompleteJpegNoHuffman,
  incompleteJpegNoQuantization,
  incompleteOneByteIdatPng,
  incompletePalettePng,
  incompleteVp8lWithOneByte,
  oversized16BitRgbaPng,
} from "../fixtures/bitmapImages";

const sourceCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/202104/c_2382709149161_77c61c62.jpg";
const previewSourceCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/preview.jpg";
const sourceVersion = boardGameCoverVersion(sourceCover);
const jpegBytes = completeImageBytes["image/jpeg"];
const pngBytes = completeImageBytes["image/png"];
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const PRODUCTION_AUTH_URL = "https://diceshock.com";
const PREVIEW_AUTH_URL = "https://diceshock-behover-preview.hndppt.workers.dev";
const invalidBitmapSamples = [
  { contentType: "image/jpeg", bytes: incompleteJpegMissingSecondQuantization },
  { contentType: "image/jpeg", bytes: incompleteJpegNoQuantization },
  { contentType: "image/jpeg", bytes: incompleteJpegNoHuffman },
  { contentType: "image/png", bytes: incompleteOneByteIdatPng },
  { contentType: "image/png", bytes: incompletePalettePng },
  { contentType: "image/png", bytes: oversized16BitRgbaPng },
  { contentType: "image/webp", bytes: incompleteVp8lWithOneByte },
  ...Object.values(incompleteHeaderOnlyWebps).map((bytes) => ({
    contentType: "image/webp",
    bytes,
  })),
];

type CoverFields = {
  sch_cover_url?: unknown;
  eng_cover_url?: unknown;
};

type CoverRow = { content?: unknown };

function coverRow(fields: CoverFields): CoverFields {
  return fields;
}

function coverRows(
  rows: CoverFields | CoverFields[] | null | undefined,
): CoverRow[] {
  const list = Array.isArray(rows) ? rows : rows ? [rows] : [];
  return list.map((fields) => ({ content: JSON.stringify(fields) }));
}

function createContext(
  rows: {
    active?: CoverFields | CoverFields[] | null;
    historical?: CoverFields | CoverFields[] | null;
  } = {},
  version?: string,
  authUrl = PRODUCTION_AUTH_URL,
  key = "gstone-images/645.jpg",
) {
  const all = vi
    .fn()
    .mockResolvedValueOnce({ results: coverRows(rows.active) })
    .mockResolvedValueOnce({ results: coverRows(rows.historical) });
  const bind = vi.fn().mockReturnValue({ all });
  const prepare = vi.fn().mockReturnValue({ bind });
  const get = vi.fn().mockResolvedValue(null);
  const put = vi.fn().mockResolvedValue({
    etag: "new-etag",
    httpEtag: '"new-etag"',
  });
  const list = vi.fn().mockResolvedValue({ objects: [] });
  const text = vi.fn(
    (body: string, status: number) => new Response(body, { status }),
  );
  const url = new URL(`http://example.test/cdn/${key}`);
  if (version) url.searchParams.set("v", version);
  const isProduction = authUrl === PRODUCTION_AUTH_URL;
  const mirror = /^gstone-images\/([1-9]\d{0,9})\.jpg$/.exec(key);
  const keyPrefix = isProduction ? "" : "preview/";
  const baseKey = mirror ? `${keyPrefix}${key}` : key;
  const versionKey =
    mirror && version
      ? `${keyPrefix}gstone-images/versions/${mirror[1]}/${version}.jpg`
      : null;
  const context = {
    req: { path: `/cdn/${key}`, url: url.toString() },
    env: {
      AUTH_URL: authUrl,
      DB: { prepare },
      R2: { get, put, list },
    },
    text,
  };
  return {
    context: context as unknown as Context<HonoCtxEnv>,
    prepare,
    bind,
    all,
    get,
    put,
    list,
    text,
    baseKey,
    versionKey,
  };
}

function createSqliteContext(
  rows: Array<{
    gstoneId: number;
    removeDate: number;
    content: string | Uint8Array;
  }>,
  authUrl = PRODUCTION_AUTH_URL,
) {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE board_games_table (gstone_id INTEGER, content BLOB, removeDate INTEGER);",
  );
  const insert = db.prepare(
    "INSERT INTO board_games_table (gstone_id, content, removeDate) VALUES (?, ?, ?);",
  );
  for (const row of rows) {
    insert.run(row.gstoneId, row.content, row.removeDate);
  }
  const prepare = vi.fn((sql: string) => ({
    bind(gstoneId: number) {
      return {
        all: async () => ({
          results: db.prepare(sql).all(gstoneId),
        }),
      };
    },
  }));
  const get = vi.fn().mockResolvedValue(null);
  const put = vi.fn().mockResolvedValue({
    etag: "new-etag",
    httpEtag: '"new-etag"',
  });
  const list = vi.fn().mockResolvedValue({ objects: [] });
  const url = new URL("http://example.test/cdn/gstone-images/645.jpg");
  const context = {
    req: { path: "/cdn/gstone-images/645.jpg", url: url.toString() },
    env: {
      AUTH_URL: authUrl,
      DB: { prepare },
      R2: { get, put, list },
    },
    text: vi.fn(
      (body: string, status: number) => new Response(body, { status }),
    ),
  };
  return {
    context: context as unknown as Context<HonoCtxEnv>,
    db,
    prepare,
    get,
    put,
    list,
  };
}

function streamOf(bytes: number[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

function storedObject(
  bytes: number[] = [9, 8],
  options: { contentType?: string; version?: string; etag?: string } = {},
) {
  const etag = options.etag ?? "old-etag";
  return {
    body: streamOf(bytes),
    httpMetadata: { contentType: options.contentType ?? "image/jpeg" },
    etag,
    httpEtag: `"${etag}"`,
    ...(options.version
      ? { customMetadata: { coverVersion: options.version } }
      : {}),
  };
}

type FakeStoredCover = {
  bytes: number[];
  version: string;
  etag: string;
  uploaded?: Date;
};

function createConditionalR2(initial: Record<string, FakeStoredCover> = {}) {
  const stored = new Map(Object.entries(initial));
  const baseTime = Date.now();
  let sequence = 0;
  const get = vi.fn(async (key: string) => {
    const item = stored.get(key);
    return item
      ? storedObject(item.bytes, {
          version: item.version,
          etag: item.etag,
        })
      : null;
  });
  const put = vi.fn(
    async (
      key: string,
      body: ArrayBuffer,
      options: {
        onlyIf?: Headers;
        customMetadata?: { coverVersion?: string };
      },
    ) => {
      const onlyIf = options.onlyIf;
      if (!(onlyIf instanceof Headers)) throw new Error("missing onlyIf");
      if (
        onlyIf.get("if-none-match") !== "*" ||
        onlyIf.get("if-match") !== null
      ) {
        throw new Error("unexpected conditional headers");
      }
      if (stored.has(key)) return null;
      sequence += 1;
      const etag = `etag-${sequence}`;
      stored.set(key, {
        bytes: Array.from(new Uint8Array(body)),
        version: options.customMetadata?.coverVersion ?? "",
        etag,
        uploaded: new Date(baseTime + sequence * 1000),
      });
      return { etag, httpEtag: `"${etag}"` };
    },
  );
  const list = vi.fn(
    async (options: { prefix?: string; limit?: number } = {}) => {
      const prefix = options.prefix ?? "";
      const objects = [...stored.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .slice(0, options.limit ?? 1000)
        .map(([key, item]) => ({
          key,
          uploaded: item.uploaded ?? new Date(0),
          etag: item.etag,
        }));
      return { objects };
    },
  );
  return {
    get,
    put,
    list,
    current: (key: string) => stored.get(key),
    has: (key: string) => stored.has(key),
  };
}

function mockBaseMirror(
  mocks: ReturnType<typeof createContext>,
  object: ReturnType<typeof storedObject>,
) {
  mocks.get.mockImplementation(async (key: string) =>
    key === mocks.baseKey ? object : null,
  );
  return mocks;
}

function mockVersionMirror(
  mocks: ReturnType<typeof createContext>,
  object: ReturnType<typeof storedObject>,
) {
  if (!mocks.versionKey) throw new Error("version key missing");
  const versionKey = mocks.versionKey;
  mocks.get.mockImplementation(async (key: string) =>
    key === versionKey ? object : null,
  );
  return mocks;
}

function imageResponse(
  bytes: number[] = jpegBytes,
  contentType = "image/jpeg",
  headers: Record<string, string> = {},
): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": contentType, ...headers },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("cdnProxy gstone cover mirror", () => {
  it("serves a versioned R2 mirror without querying D1 or the source", async () => {
    const mocks = createContext({}, sourceVersion);
    mockVersionMirror(
      mocks,
      storedObject([9, 8], {
        contentType: "image/webp",
        version: sourceVersion,
      }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array([9, 8]).buffer,
    );
    expect(mocks.get).toHaveBeenCalledWith(mocks.versionKey);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("serves a matching legacy base mirror for a versioned request", async () => {
    const mocks = createContext({}, sourceVersion);
    mockBaseMirror(mocks, storedObject([9, 8], { version: sourceVersion }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("max-age=31536000");
    expect(mocks.get).toHaveBeenNthCalledWith(1, mocks.versionKey);
    expect(mocks.get).toHaveBeenNthCalledWith(2, mocks.baseKey);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps serving an existing legacy mirror for unversioned requests", async () => {
    const mocks = createContext();
    mockBaseMirror(mocks, storedObject());
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array([9, 8]).buffer,
    );
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes a legacy mirror when the current source version is requested", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mockBaseMirror(mocks, storedObject([9]));
    const fetchMock = vi.fn(async () => imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array(jpegBytes).buffer,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      sourceCover,
      expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }),
    );
    expect(mocks.put).toHaveBeenCalledWith(
      mocks.versionKey,
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: sourceVersion },
        onlyIf: expect.any(Headers),
      },
    );
    const putOptions = mocks.put.mock.calls[0]?.[2] as {
      onlyIf?: Headers;
    };
    expect(putOptions.onlyIf?.get("If-None-Match")).toBe("*");
    expect(putOptions.onlyIf?.get("If-Match")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      sourceCover,
      expect.objectContaining({
        headers: { "Accept-Encoding": "identity" },
      }),
    );
  });

  it("normalizes source URLs consistently across the resolver and CDN", async () => {
    const specialSource = "https://oss.gstonegames.com/封 面.jpg";
    const specialVersion = boardGameCoverVersion(specialSource);
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: specialSource }) },
      specialVersion,
    );
    mockBaseMirror(mocks, storedObject([9]));
    const fetchMock = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(specialVersion).toBe(
      boardGameCoverVersion(new URL(specialSource).toString()),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      new URL(specialSource).toString(),
      expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }),
    );
    expect(mocks.put).toHaveBeenCalledWith(
      mocks.versionKey,
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: specialVersion },
        onlyIf: expect.any(Headers),
      },
    );
  });

  it("does not refresh a legacy mirror for a version that is not current, and uses no-store", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      "deadbeef",
    );
    mockBaseMirror(mocks, storedObject([9]));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([9]).buffer);
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("retries a failed refresh, does not cache the old mirror in the meantime, then refreshes on recovery", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mockBaseMirror(mocks, storedObject([9]));
    mocks.all
      .mockReset()
      .mockResolvedValue({
        results: coverRows({ sch_cover_url: sourceCover }),
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const first = await cdnProxy(mocks.context);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.arrayBuffer()).toEqual(new Uint8Array([9]).buffer);
    expect(mocks.put).not.toHaveBeenCalled();

    const second = await cdnProxy(mocks.context);
    expect(second.status).toBe(200);
    expect(second.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await second.arrayBuffer()).toEqual(
      new Uint8Array(jpegBytes).buffer,
    );
    expect(mocks.put).toHaveBeenCalledWith(
      mocks.versionKey,
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: sourceVersion },
        onlyIf: expect.any(Headers),
      },
    );
  });

  it("fetches an unmirrored active cover, stores its version and returns the image", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    const fetchMock = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array(jpegBytes).buffer,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      sourceCover,
      expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }),
    );
    expect(mocks.put).toHaveBeenCalledWith(
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: sourceVersion },
        onlyIf: expect.any(Headers),
      },
    );
    const putOptions = mocks.put.mock.calls[0]?.[2] as {
      onlyIf?: Headers;
    };
    expect(putOptions.onlyIf?.get("If-None-Match")).toBe("*");
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
  });

  it("does not cache a newly fetched image under a mismatched requested version", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      "deadbeef",
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(imageResponse()));

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.put).toHaveBeenCalledWith(
      `gstone-images/versions/645/${sourceVersion}.jpg`,
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: sourceVersion },
        onlyIf: expect.any(Headers),
      },
    );
  });

  it("does not let an older cold fetch overwrite a newer mirror", async () => {
    const newerSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/newer.jpg";
    const newerVersion = boardGameCoverVersion(newerSource);
    let currentSource = sourceCover;
    const oldStarted = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (sourceUrl: string) => {
        if (sourceUrl === sourceCover) {
          oldStarted.resolve();
          await releaseOld.promise;
          return imageResponse(jpegBytes);
        }
        if (sourceUrl === newerSource) {
          return imageResponse(jpegBytes);
        }
        throw new Error(`unexpected source ${sourceUrl}`);
      }),
    );
    const r2 = createConditionalR2();
    const contextFor = (version: string) => {
      const mocks = createContext(
        { active: coverRow({ sch_cover_url: sourceCover }) },
        version,
      );
      mocks.all.mockReset().mockImplementation(async () => ({
        results: coverRows({ sch_cover_url: currentSource }),
      }));
      mocks.get.mockImplementation(r2.get);
      mocks.put.mockImplementation(r2.put);
      return mocks;
    };
    const oldContext = contextFor(sourceVersion);
    const newerContext = contextFor(newerVersion);
    const newerKey = newerContext.versionKey;
    const oldKey = oldContext.versionKey;
    if (!newerKey || !oldKey) throw new Error("version key missing");

    const oldRequest = cdnProxy(oldContext.context);
    await oldStarted.promise;
    currentSource = newerSource;
    const newerRequest = cdnProxy(newerContext.context);
    releaseOld.resolve();
    const [oldResponse, newerResponse] = await Promise.all([
      oldRequest,
      newerRequest,
    ]);
    expect(newerResponse.status).toBe(200);
    expect(newerResponse.headers.get("cache-control")).toContain(
      "max-age=31536000",
    );
    expect(r2.current(newerKey)?.version).toBe(newerVersion);
    expect(r2.current(newerKey)?.bytes).toEqual(jpegBytes);

    expect(oldResponse.status).toBe(200);
    expect(oldResponse.headers.get("cache-control")).toContain(
      "max-age=31536000",
    );
    expect(r2.current(newerKey)?.version).toBe(newerVersion);
    expect(r2.current(newerKey)?.bytes).toEqual(jpegBytes);
    expect(r2.current(oldKey)?.version).toBe(sourceVersion);
    expect(r2.current(oldKey)?.bytes).toEqual(jpegBytes);
    expect(newerContext.put.mock.calls[0]?.[0]).toBe(newerKey);
    expect(oldContext.put.mock.calls[0]?.[0]).toBe(oldKey);
    const oldPutOptions = oldContext.put.mock.calls[0]?.[2] as {
      onlyIf?: Headers;
    };
    expect(oldPutOptions.onlyIf?.get("If-None-Match")).toBe("*");
  });

  it("does not let an older refresh overwrite a newer mirror", async () => {
    const newerSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/newer.jpg";
    const newerVersion = boardGameCoverVersion(newerSource);
    let currentSource = sourceCover;
    const oldStarted = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (sourceUrl: string) => {
        if (sourceUrl === sourceCover) {
          oldStarted.resolve();
          await releaseOld.promise;
          return imageResponse(jpegBytes);
        }
        if (sourceUrl === newerSource) {
          return imageResponse(jpegBytes);
        }
        throw new Error(`unexpected source ${sourceUrl}`);
      }),
    );
    const r2 = createConditionalR2({
      "gstone-images/645.jpg": {
        bytes: [1],
        version: "legacy",
        etag: "old-etag",
      },
    });
    const contextFor = (version: string) => {
      const mocks = createContext(
        { active: coverRow({ sch_cover_url: sourceCover }) },
        version,
      );
      mocks.all.mockReset().mockImplementation(async () => ({
        results: coverRows({ sch_cover_url: currentSource }),
      }));
      mocks.get.mockImplementation(r2.get);
      mocks.put.mockImplementation(r2.put);
      return mocks;
    };
    const oldContext = contextFor(sourceVersion);
    const newerContext = contextFor(newerVersion);
    const newerKey = newerContext.versionKey;
    const oldKey = oldContext.versionKey;
    if (!newerKey || !oldKey) throw new Error("version key missing");

    const oldRequest = cdnProxy(oldContext.context);
    await oldStarted.promise;
    currentSource = newerSource;
    const newerRequest = cdnProxy(newerContext.context);
    releaseOld.resolve();
    const [oldResponse, newerResponse] = await Promise.all([
      oldRequest,
      newerRequest,
    ]);
    expect(newerResponse.status).toBe(200);
    expect(newerResponse.headers.get("cache-control")).toContain(
      "max-age=31536000",
    );
    expect(r2.current(newerKey)?.version).toBe(newerVersion);
    expect(r2.current(newerKey)?.bytes).toEqual(jpegBytes);
    expect(r2.current("gstone-images/645.jpg")?.version).toBe("legacy");

    expect(oldResponse.status).toBe(200);
    expect(oldResponse.headers.get("cache-control")).toContain(
      "max-age=31536000",
    );
    expect(r2.current(newerKey)?.version).toBe(newerVersion);
    expect(r2.current(newerKey)?.bytes).toEqual(jpegBytes);
    expect(r2.current("gstone-images/645.jpg")?.version).toBe("legacy");
    expect(r2.current(oldKey)?.version).toBe(sourceVersion);
    expect(newerContext.put.mock.calls[0]?.[0]).toBe(newerKey);
    expect(oldContext.put.mock.calls[0]?.[0]).toBe(oldKey);
    const oldPutOptions = oldContext.put.mock.calls[0]?.[2] as {
      onlyIf?: Headers;
    };
    expect(oldPutOptions.onlyIf?.get("If-None-Match")).toBe("*");
  });

  it("limits concurrent near-limit source body reads to one at a time", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    mocks.all.mockReset().mockResolvedValue({
      results: coverRows({ sch_cover_url: sourceCover }),
    });
    const largeJpeg = new Uint8Array(MAX_COVER_BYTES);
    largeJpeg.set(jpegBytes);
    const firstStarted = Promise.withResolvers<void>();
    let resolveFirst: (response: Response) => void = () => {};
    let fetchCount = 0;
    const fetchMock = vi.fn((sourceUrl: string) => {
      if (sourceUrl !== sourceCover)
        throw new Error(`unexpected source ${sourceUrl}`);
      fetchCount += 1;
      if (fetchCount === 1) {
        firstStarted.resolve();
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        new Response(largeJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = [
      cdnProxy(mocks.context),
      cdnProxy(mocks.context),
      cdnProxy(mocks.context),
    ];
    await firstStarted.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFirst(
      new Response(largeJpeg, {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      }),
    );

    const responses = await Promise.all(pending);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(responses.map((response) => response.status)).toEqual([
      200, 200, 200,
    ]);
  });

  it("recovers the fill slot when a source request never settles", async () => {
    vi.useFakeTimers();
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    mocks.all.mockReset().mockResolvedValue({
      results: coverRows({ sch_cover_url: sourceCover }),
    });
    const firstStarted = Promise.withResolvers<void>();
    let resolveFirst: (response: Response) => void = () => {};
    let fetchCount = 0;
    const fetchMock = vi.fn((sourceUrl: string) => {
      if (sourceUrl !== sourceCover)
        throw new Error(`unexpected source ${sourceUrl}`);
      fetchCount += 1;
      if (fetchCount === 1) {
        firstStarted.resolve();
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(imageResponse());
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = cdnProxy(mocks.context);
    await firstStarted.promise;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(GSTONE_COVER_FETCH_TIMEOUT_MS + 1);

    const timedOut = await first;
    expect(timedOut.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
    const recovered = await cdnProxy(mocks.context);
    expect(recovered.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveFirst(imageResponse());
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("cancels a mirror recheck that resolves after the load timeout", async () => {
    vi.useFakeTimers();
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    const late = Promise.withResolvers<ReturnType<typeof storedObject>>();
    const cancel = vi.fn(async () => {});
    const lateObject = {
      ...storedObject([5], { version: sourceVersion, etag: "late" }),
      body: { cancel } as unknown as ReadableStream<Uint8Array>,
    };
    let gets = 0;
    mocks.get.mockImplementation(async (key: string) => {
      if (key !== mocks.baseKey) return null;
      gets += 1;
      return gets === 1 ? null : late.promise;
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const pending = cdnProxy(mocks.context);
    await vi.advanceTimersByTimeAsync(0);
    expect(gets).toBe(2);
    await vi.advanceTimersByTimeAsync(GSTONE_COVER_FETCH_TIMEOUT_MS + 1);
    const response = await pending;
    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();

    late.resolve(lateObject);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("recovers the fill slot when body cancellation never settles", async () => {
    vi.useFakeTimers();
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    mocks.all.mockReset().mockResolvedValue({
      results: coverRows({ sch_cover_url: sourceCover }),
    });
    const body = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        return new Promise<void>(() => {});
      },
    });
    const fetchStarted = Promise.withResolvers<void>();
    let fetchCount = 0;
    const fetchMock = vi.fn((sourceUrl: string) => {
      if (sourceUrl !== sourceCover)
        throw new Error(`unexpected source ${sourceUrl}`);
      fetchCount += 1;
      if (fetchCount === 1) {
        fetchStarted.resolve();
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          }),
        );
      }
      return Promise.resolve(imageResponse());
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = cdnProxy(mocks.context);
    await fetchStarted.promise;
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(GSTONE_COVER_FETCH_TIMEOUT_MS + 1);
    const firstResponse = await first;
    expect(firstResponse.status).toBe(404);

    vi.useRealTimers();
    const recovered = await cdnProxy(mocks.context);
    expect(recovered.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("times out a blocked R2 write without accumulating background writes", async () => {
    vi.useFakeTimers();
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    mocks.all.mockReset().mockResolvedValue({
      results: coverRows({ sch_cover_url: sourceCover }),
    });
    const fetchMock = vi.fn(async () => imageResponse());
    vi.stubGlobal("fetch", fetchMock);
    const putStarted = Promise.withResolvers<void>();
    const releasePut = Promise.withResolvers<void>();
    let putCount = 0;
    mocks.put.mockImplementation(async () => {
      putCount += 1;
      if (putCount === 1) {
        putStarted.resolve();
        await releasePut.promise;
      }
      return { etag: `etag-${putCount}`, httpEtag: `"etag-${putCount}"` };
    });

    const first = cdnProxy(mocks.context);
    await putStarted.promise;
    await vi.advanceTimersByTimeAsync(GSTONE_COVER_WRITE_TIMEOUT_MS + 1);

    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.headers.get("cache-control")).toBe("no-store");
    const secondResponse = await cdnProxy(mocks.context);
    expect(secondResponse.status).toBe(200);
    expect(secondResponse.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(putCount).toBe(1);

    releasePut.resolve();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    const recovered = await cdnProxy(mocks.context);
    expect(recovered.status).toBe(200);
    expect(putCount).toBe(2);
  });

  it("separates queue waiting from the source fetch timeout for different IDs", async () => {
    vi.useFakeTimers();
    expect(6 * 1100).toBeLessThan(GSTONE_COVER_QUEUE_TIMEOUT_MS);
    const fetchResolvers: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          fetchResolvers.push(resolve);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const requests = Array.from({ length: 6 }, (_, index) => {
      const id = 700 + index;
      const mocks = createContext(
        { active: coverRow({ sch_cover_url: sourceCover }) },
        undefined,
        PRODUCTION_AUTH_URL,
        `gstone-images/${id}.jpg`,
      );
      mocks.all.mockReset().mockResolvedValue({
        results: coverRows({ sch_cover_url: sourceCover }),
      });
      return cdnProxy(mocks.context);
    });
    await vi.advanceTimersByTimeAsync(0);

    for (let index = 0; index < requests.length; index += 1) {
      expect(fetchResolvers).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1100);
      fetchResolvers[index](imageResponse());
      await vi.advanceTimersByTimeAsync(0);
    }
    const responses = await Promise.all(requests);
    expect(responses.every((response) => response.status === 200)).toBe(true);
    vi.useRealTimers();
  });

  it("holds the cache fill slot until a blocked R2 write completes", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    mocks.all.mockReset().mockResolvedValue({
      results: coverRows({ sch_cover_url: sourceCover }),
    });
    const largeJpeg = new Uint8Array(MAX_COVER_BYTES);
    largeJpeg.set(jpegBytes);
    const fetchMock = vi.fn((sourceUrl: string) => {
      if (sourceUrl !== sourceCover)
        throw new Error(`unexpected source ${sourceUrl}`);
      return Promise.resolve(
        new Response(largeJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const putStarted = Promise.withResolvers<void>();
    const releasePut = Promise.withResolvers<void>();
    let putCount = 0;
    mocks.put.mockImplementation(async () => {
      putCount += 1;
      if (putCount === 1) {
        putStarted.resolve();
        await releasePut.promise;
      }
      return { etag: `etag-${putCount}`, httpEtag: `"etag-${putCount}"` };
    });

    const first = cdnProxy(mocks.context);
    await putStarted.promise;
    const second = cdnProxy(mocks.context);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    releasePut.resolve();
    const responses = await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
  });

  it("coalesces concurrent cache misses for the same version", async () => {
    const r2 = createConditionalR2();
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mocks.all.mockReset().mockResolvedValue({
      results: coverRows({ sch_cover_url: sourceCover }),
    });
    mocks.get.mockImplementation(r2.get);
    mocks.put.mockImplementation(r2.put);
    mocks.list.mockImplementation(r2.list);
    const fetchMock = vi.fn(async (sourceUrl: string) => {
      if (sourceUrl !== sourceCover)
        throw new Error(`unexpected source ${sourceUrl}`);
      return imageResponse(jpegBytes);
    });
    vi.stubGlobal("fetch", fetchMock);

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => cdnProxy(mocks.context)),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r2.put).toHaveBeenCalledTimes(1);
    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(
      responses.every((response) =>
        response.headers.get("cache-control")?.includes("max-age=31536000"),
      ),
    ).toBe(true);
    expect(mocks.versionKey).not.toBeNull();
    if (!mocks.versionKey) throw new Error("version key missing");
    expect(r2.current(mocks.versionKey)?.version).toBe(sourceVersion);
  });

  it("falls back to a historical cover whose version matches the request", async () => {
    const currentSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/current.jpg";
    const oldSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202103/old.jpg";
    const oldVersion = boardGameCoverVersion(oldSource);
    const mocks = createContext(
      {
        active: coverRow({ sch_cover_url: currentSource }),
        historical: coverRow({ sch_cover_url: oldSource }),
      },
      oldVersion,
    );
    const fetchMock = vi.fn(async (sourceUrl: string) => {
      if (sourceUrl === oldSource) return imageResponse(jpegBytes);
      if (sourceUrl === currentSource)
        return new Response("unavailable", { status: 503 });
      throw new Error(`unexpected source ${sourceUrl}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain(
      "max-age=31536000",
    );
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array(jpegBytes).buffer,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      oldSource,
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(mocks.put).toHaveBeenCalledTimes(1);
    expect(mocks.put).toHaveBeenCalledWith(
      `gstone-images/versions/645/${oldVersion}.jpg`,
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: oldVersion },
        onlyIf: expect.any(Headers),
      },
    );
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
  });

  it("prefers a historical version over a prewarmed current mirror", async () => {
    const currentSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/current-warm.jpg";
    const oldSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202103/old-warm.jpg";
    const currentVersion = boardGameCoverVersion(currentSource);
    const oldVersion = boardGameCoverVersion(oldSource);
    const currentKey = `gstone-images/versions/645/${currentVersion}.jpg`;
    const oldKey = `gstone-images/versions/645/${oldVersion}.jpg`;
    const r2 = createConditionalR2({
      [currentKey]: {
        bytes: [7],
        version: currentVersion,
        etag: "current",
        uploaded: new Date(2000),
      },
    });
    const mocks = createContext(
      {
        active: coverRow({ sch_cover_url: currentSource }),
        historical: coverRow({ sch_cover_url: oldSource }),
      },
      oldVersion,
    );
    mocks.get.mockImplementation(r2.get);
    mocks.put.mockImplementation(r2.put);
    mocks.list.mockImplementation(r2.list);
    const fetchMock = vi.fn(async (sourceUrl: string) => {
      if (sourceUrl === oldSource) return imageResponse(jpegBytes);
      throw new Error(`unexpected source ${sourceUrl}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array(jpegBytes).buffer,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      oldSource,
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(r2.current(currentKey)?.bytes).toEqual([7]);
    expect(r2.current(oldKey)?.version).toBe(oldVersion);
  });

  it("prefers a historical version over a prewarmed current mirror when a base exists", async () => {
    const currentSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/current-base.jpg";
    const oldSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202103/old-base.jpg";
    const currentVersion = boardGameCoverVersion(currentSource);
    const oldVersion = boardGameCoverVersion(oldSource);
    const currentKey = `gstone-images/versions/645/${currentVersion}.jpg`;
    const oldKey = `gstone-images/versions/645/${oldVersion}.jpg`;
    const r2 = createConditionalR2({
      "gstone-images/645.jpg": {
        bytes: [1],
        version: "legacy",
        etag: "base",
        uploaded: new Date(1000),
      },
      [currentKey]: {
        bytes: [7],
        version: currentVersion,
        etag: "current",
        uploaded: new Date(2000),
      },
    });
    const mocks = createContext(
      {
        active: coverRow({ sch_cover_url: currentSource }),
        historical: coverRow({ sch_cover_url: oldSource }),
      },
      oldVersion,
    );
    mocks.get.mockImplementation(r2.get);
    mocks.put.mockImplementation(r2.put);
    mocks.list.mockImplementation(r2.list);
    const fetchMock = vi.fn(async (sourceUrl: string) => {
      if (sourceUrl === oldSource) return imageResponse(jpegBytes);
      throw new Error(`unexpected source ${sourceUrl}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array(jpegBytes).buffer,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      oldSource,
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(r2.current(currentKey)?.bytes).toEqual([7]);
    expect(r2.current("gstone-images/645.jpg")?.version).toBe("legacy");
    expect(r2.current(oldKey)?.version).toBe(oldVersion);
  });

  it("reuses the current versioned mirror for a stale requested version", async () => {
    const newerSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/newer.jpg";
    const newerVersion = boardGameCoverVersion(newerSource);
    const newerKey = `gstone-images/versions/645/${newerVersion}.jpg`;
    const r2 = createConditionalR2({
      [newerKey]: {
        bytes: [1],
        version: newerVersion,
        etag: "cached",
        uploaded: new Date(),
      },
    });
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: newerSource }) },
      "deadbeef",
    );
    mocks.get.mockImplementation(r2.get);
    mocks.put.mockImplementation(r2.put);
    mocks.list.mockImplementation(r2.list);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([1]).buffer);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
  });

  it("cancels the unused base mirror body when serving another version", async () => {
    const currentSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/current-unused-base.jpg";
    const currentVersion = boardGameCoverVersion(currentSource);
    const requestedVersion = boardGameCoverVersion(
      "https://oss.gstonegames.com/static/image/gameimgZh/202103/requested-unused-base.jpg",
    );
    const currentKey = `gstone-images/versions/645/${currentVersion}.jpg`;
    const baseCancel = vi.fn(async () => {});
    const base = {
      ...storedObject([9], { version: "legacy", etag: "base" }),
      body: { cancel: baseCancel } as unknown as ReadableStream<Uint8Array>,
    };
    const currentMirror = storedObject([7], {
      version: currentVersion,
      etag: "current",
    });
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: currentSource }) },
      requestedVersion,
    );
    mocks.get.mockImplementation(async (key: string) => {
      if (key === mocks.baseKey) return base;
      if (key === currentKey) return currentMirror;
      return null;
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([7]).buffer);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(baseCancel).toHaveBeenCalledTimes(1);
  });

  it("keeps the latest versioned mirror when a refresh fails, then retries", async () => {
    const newerSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/newer.jpg";
    const newerVersion = boardGameCoverVersion(newerSource);
    let currentSource = sourceCover;
    let newerAvailable = false;
    const fetchMock = vi.fn(async (sourceUrl: string) => {
      if (sourceUrl === sourceCover) return imageResponse(jpegBytes);
      if (sourceUrl === newerSource) {
        return newerAvailable
          ? imageResponse(pngBytes, "image/png")
          : new Response("unavailable", { status: 503 });
      }
      throw new Error(`unexpected source ${sourceUrl}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const r2 = createConditionalR2();
    const contextFor = (version: string) => {
      const mocks = createContext(
        { active: coverRow({ sch_cover_url: sourceCover }) },
        version,
      );
      mocks.all.mockReset().mockImplementation(async () => ({
        results: coverRows({ sch_cover_url: currentSource }),
      }));
      mocks.get.mockImplementation(r2.get);
      mocks.put.mockImplementation(r2.put);
      mocks.list.mockImplementation(r2.list);
      return mocks;
    };
    const oldContext = contextFor(sourceVersion);
    const newerContext = contextFor(newerVersion);
    const oldKey = oldContext.versionKey;
    const newerKey = newerContext.versionKey;
    if (!oldKey || !newerKey) throw new Error("version key missing");

    const first = await cdnProxy(oldContext.context);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toContain("max-age=31536000");
    expect(r2.current(oldKey)?.version).toBe(sourceVersion);

    currentSource = newerSource;
    const failed = await cdnProxy(newerContext.context);
    expect(failed.status).toBe(200);
    expect(failed.headers.get("cache-control")).toBe("no-store");
    expect(await failed.arrayBuffer()).toEqual(
      new Uint8Array(jpegBytes).buffer,
    );
    expect(r2.current(newerKey)).toBeUndefined();
    expect(r2.current(oldKey)?.version).toBe(sourceVersion);

    newerAvailable = true;
    const retry = await cdnProxy(newerContext.context);
    expect(retry.status).toBe(200);
    expect(retry.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await retry.arrayBuffer()).toEqual(new Uint8Array(pngBytes).buffer);
    expect(r2.current(newerKey)?.version).toBe(newerVersion);
    expect(r2.current(oldKey)?.version).toBe(sourceVersion);
  });

  it("prefers the newest versioned mirror over an older base mirror after a failed refresh", async () => {
    const cachedSource =
      "https://oss.gstonegames.com/static/image/gameimgZh/202104/cached.jpg";
    const cachedVersion = boardGameCoverVersion(cachedSource);
    const cachedKey = `gstone-images/versions/645/${cachedVersion}.jpg`;
    const r2 = createConditionalR2({
      "gstone-images/645.jpg": {
        bytes: [1],
        version: "legacy",
        etag: "base",
        uploaded: new Date(1000),
      },
      [cachedKey]: {
        bytes: [2],
        version: cachedVersion,
        etag: "cached",
        uploaded: new Date(2000),
      },
    });
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mocks.get.mockImplementation(r2.get);
    mocks.put.mockImplementation(r2.put);
    mocks.list.mockImplementation(r2.list);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([2]).buffer);
    expect(r2.current("gstone-images/645.jpg")?.version).toBe("legacy");
  });

  it("keeps serving the base mirror when optional version-key reads throw", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      "deadbeef",
    );
    mocks.get.mockImplementation(async (key: string) => {
      if (key.includes("/versions/")) throw new Error("version read failed");
      if (key === mocks.baseKey) return storedObject([9]);
      return null;
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([9]).buffer);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to the most recent historical row when no active row has a cover", async () => {
    const mocks = createContext({
      active: null,
      historical: coverRow({ eng_cover_url: sourceCover }),
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(imageResponse()));

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(String(mocks.prepare.mock.calls[0]?.[0])).toContain("removeDate = 0");
    expect(String(mocks.prepare.mock.calls[1]?.[0])).toContain("removeDate > 0");
    expect(String(mocks.prepare.mock.calls[1]?.[0])).toContain(
      "ORDER BY removeDate DESC",
    );
  });

  it("isolates preview cover writes under a separate R2 key prefix", async () => {
    const production = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    const preview = createContext(
      { active: coverRow({ sch_cover_url: previewSourceCover }) },
      undefined,
      PREVIEW_AUTH_URL,
    );
    const productionFetch = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", productionFetch);
    await cdnProxy(production.context);
    expect(production.put).toHaveBeenCalledWith(
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      expect.anything(),
    );

    const previewFetch = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", previewFetch);
    await cdnProxy(preview.context);
    expect(preview.get).toHaveBeenCalledWith("preview/gstone-images/645.jpg");
    expect(preview.put).toHaveBeenCalledWith(
      "preview/gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      expect.anything(),
    );
    expect(preview.put).not.toHaveBeenCalledWith(
      "gstone-images/645.jpg",
      expect.anything(),
      expect.anything(),
    );
  });

  it("isolates preview versioned cover writes under a separate R2 key prefix", async () => {
    const previewVersion = boardGameCoverVersion(previewSourceCover);
    const preview = createContext(
      { active: coverRow({ sch_cover_url: previewSourceCover }) },
      previewVersion,
      PREVIEW_AUTH_URL,
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(imageResponse()));

    const response = await cdnProxy(preview.context);

    expect(response.status).toBe(200);
    expect(preview.get).toHaveBeenCalledWith(preview.versionKey);
    expect(preview.put).toHaveBeenCalledWith(
      `preview/gstone-images/versions/645/${previewVersion}.jpg`,
      expect.any(ArrayBuffer),
      expect.anything(),
    );
  });

  it("serves an existing mirror with no-store when D1 throws during version validation", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mockBaseMirror(mocks, storedObject([9]));
    mocks.all.mockReset().mockRejectedValue(new Error("D1 unavailable"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([9]).buffer);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("rejects SVG covers at the source", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          imageResponse(
            Array.from(new TextEncoder().encode("<svg></svg>")),
            "image/svg+xml",
          ),
        ),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("rejects a JPEG declaration whose bytes are not a JPEG image", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        imageResponse(Array.from(new TextEncoder().encode("not an image"))),
      ),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("rejects a JPEG declaration whose bytes are actually PNG", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(imageResponse(pngBytes, "image/jpeg")),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("does not fetch an untrusted source URL", async () => {
    const mocks = createContext({
      active: coverRow({
        sch_cover_url: "https://oss.gstonegames.com.evil.test/cover.jpg",
      }),
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toMatch(/^image\//);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("refuses a 302 source redirect without following or caching it", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.test/cover.jpg" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledWith(
      sourceCover,
      expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }),
    );
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("returns 404 when the source image cannot be loaded", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("no", { status: 502 })),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("rejects a declared oversized response before reading its body", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        imageResponse(jpegBytes, "image/jpeg", {
          "content-length": String(MAX_COVER_BYTES + 1),
        }),
      ),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("rejects a truncated 200 response whose length does not match Content-Length", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        imageResponse(jpegBytes, "image/jpeg", {
          "content-length": String(jpegBytes.length + 10),
        }),
      ),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("accepts a complete image whose Content-Length describes encoded bytes", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        imageResponse(jpegBytes, "image/jpeg", {
          "content-encoding": "gzip",
          "content-length": String(jpegBytes.length - 20),
        }),
      ),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(mocks.put).toHaveBeenCalled();
  });

  it("stops reading when an undeclared response exceeds the limit", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(imageResponse(Array(MAX_COVER_BYTES + 1).fill(1))),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("returns 404 when reading the source body fails midway", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(jpegBytes));
        controller.error(new Error("stream interrupted"));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      ),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("keeps serving an old mirror with no-store when a refresh source stalls before headers", async () => {
    vi.useFakeTimers();
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mockBaseMirror(mocks, storedObject([9]));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        (_sourceUrl: string, init?: { signal?: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true },
            );
          }),
      ),
    );

    const pending = cdnProxy(mocks.context);
    await vi.advanceTimersByTimeAsync(GSTONE_COVER_FETCH_TIMEOUT_MS + 1);
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([9]).buffer);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("keeps serving an old mirror with no-store when a refresh response body stalls", async () => {
    vi.useFakeTimers();
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mockBaseMirror(mocks, storedObject([9]));
    const stalledBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(jpegBytes));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(stalledBody, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      ),
    );

    const pending = cdnProxy(mocks.context);
    await vi.advanceTimersByTimeAsync(GSTONE_COVER_FETCH_TIMEOUT_MS + 1);
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([9]).buffer);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("skips the newest historical rows without a cover and uses an older valid one", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: "" }),
      historical: [
        coverRow({}),
        coverRow({
          sch_cover_url: "https://oss.gstonegames.com.evil.test/cover.jpg",
        }),
        coverRow({ sch_cover_url: sourceCover }),
      ],
    });
    const fetchMock = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      sourceCover,
      expect.objectContaining({ redirect: "manual", signal: expect.any(AbortSignal) }),
    );
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
  });

  it("rejects a 206 partial image and serves the existing mirror with no-store", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mockBaseMirror(mocks, storedObject([9]));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(new Uint8Array(jpegBytes), {
          status: 206,
          headers: {
            "content-type": "image/jpeg",
            "content-range": "bytes 0-5/20000",
          },
        }),
      ),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([9]).buffer);
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("keeps non-cover preview assets on their original keys and cache policy", async () => {
    for (const asset of [
      { key: "avatars/u/a.jpg", contentType: "image/jpeg" },
      { key: "up/file.pdf", contentType: "application/pdf" },
      { key: "fonts/a.woff2", contentType: "font/woff2" },
    ]) {
      const mocks = createContext(
        {},
        "deadbeef",
        PREVIEW_AUTH_URL,
        asset.key,
      );
      mocks.get.mockResolvedValueOnce(
        storedObject([1, 2], { contentType: asset.contentType }),
      );
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const response = await cdnProxy(mocks.context);

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain(
        "max-age=31536000",
      );
      expect(mocks.get).toHaveBeenCalledWith(asset.key);
      expect(fetchMock).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("accepts complete decodable source images for every supported bitmap type", async () => {
    for (const [contentType, bytes] of Object.entries(completeImageBytes)) {
      const mocks = createContext({
        active: coverRow({ sch_cover_url: sourceCover }),
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(imageResponse([...bytes], contentType)),
      );

      const response = await cdnProxy(mocks.context);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(contentType);
      expect(await response.arrayBuffer()).toEqual(
        new Uint8Array(bytes).buffer,
      );
      expect(mocks.put).toHaveBeenCalledWith(
        "gstone-images/645.jpg",
        expect.any(ArrayBuffer),
        {
          httpMetadata: { contentType },
          customMetadata: { coverVersion: sourceVersion },
          onlyIf: expect.any(Headers),
        },
      );
      vi.unstubAllGlobals();
    }
  });

  it("rejects truncated source images even when the declared length matches", async () => {
    for (const [contentType, bytes] of Object.entries(completeImageBytes)) {
      const truncated = bytes.slice(0, -1);
      const mocks = createContext({
        active: coverRow({ sch_cover_url: sourceCover }),
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          imageResponse(truncated, contentType, {
            "content-length": String(truncated.length),
          }),
        ),
      );

      const response = await cdnProxy(mocks.context);

      expect(response.status).toBe(404);
      expect(mocks.put).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the old mirror with no-store when a refresh returns a truncated JPEG", async () => {
    const truncated = jpegBytes.slice(0, -1);
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mockBaseMirror(mocks, storedObject([9, 8]));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        imageResponse(truncated, "image/jpeg", {
          "content-length": String(truncated.length),
        }),
      ),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array([9, 8]).buffer,
    );
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("rejects images missing dependent decode blocks on a cold mirror", async () => {
    for (const sample of invalidBitmapSamples) {
      const mocks = createContext({
        active: coverRow({ sch_cover_url: sourceCover }),
      });
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            imageResponse(sample.bytes, sample.contentType),
          ),
      );

      const response = await cdnProxy(mocks.context);

      expect(response.status).toBe(404);
      expect(mocks.put).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the old mirror when refresh images are missing dependent decode blocks", async () => {
    for (const sample of invalidBitmapSamples) {
      const mocks = createContext(
        { active: coverRow({ sch_cover_url: sourceCover }) },
        sourceVersion,
      );
      mockBaseMirror(mocks, storedObject([9, 8]));
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            imageResponse(sample.bytes, sample.contentType),
          ),
      );

      const response = await cdnProxy(mocks.context);

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.arrayBuffer()).toEqual(
        new Uint8Array([9, 8]).buffer,
      );
      expect(mocks.put).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("skips malformed legacy BLOB JSON and falls back to an older valid historical cover", async () => {
    const sqlite = createSqliteContext([
      {
        gstoneId: 645,
        removeDate: 0,
        content: new TextEncoder().encode('{"sch_cover_url":'),
      },
      { gstoneId: 645, removeDate: 20, content: new Uint8Array() },
      {
        gstoneId: 645,
        removeDate: 10,
        content: JSON.stringify({ sch_cover_url: sourceCover }),
      },
    ]);
    try {
      const fetchMock = vi.fn().mockResolvedValue(imageResponse());
      vi.stubGlobal("fetch", fetchMock);

      const response = await cdnProxy(sqlite.context);

      expect(response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledWith(
        sourceCover,
        expect.objectContaining({
          redirect: "manual",
          signal: expect.any(AbortSignal),
        }),
      );
      expect(sqlite.prepare).toHaveBeenCalledTimes(2);
      expect(String(sqlite.prepare.mock.calls[0]?.[0])).toContain(
        "removeDate = 0",
      );
      expect(String(sqlite.prepare.mock.calls[1]?.[0])).toContain(
        "ORDER BY removeDate DESC",
      );
      expect(sqlite.put).toHaveBeenCalledWith(
        "gstone-images/645.jpg",
        expect.any(ArrayBuffer),
        {
          httpMetadata: { contentType: "image/jpeg" },
          customMetadata: { coverVersion: sourceVersion },
          onlyIf: expect.any(Headers),
        },
      );
    } finally {
      sqlite.db.close();
    }
  });

  it("normalizes existing mirror MIME types before the bitmap whitelist", async () => {
    for (const contentType of ["Image/JPEG", "image/jpeg; charset=binary"]) {
      const mocks = createContext();
      mockBaseMirror(mocks, storedObject([9, 8], { contentType }));
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const response = await cdnProxy(mocks.context);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/jpeg");
      expect(response.headers.get("cache-control")).toContain(
        "max-age=31536000",
      );
      expect(fetchMock).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("serves a legacy mirror with normalized MIME and no-store after a failed refresh", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mockBaseMirror(
      mocks,
      storedObject([9, 8], { contentType: "image/jpeg; charset=binary" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array([9, 8]).buffer,
    );
  });

  it("still rejects an existing mirror whose normalized MIME is SVG", async () => {
    const mocks = createContext({}, sourceVersion);
    mockBaseMirror(
      mocks,
      storedObject([9, 8], {
        contentType: "image/svg+xml",
        version: sourceVersion,
      }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 404 when neither an active nor historical row exists", async () => {
    const mocks = createContext();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });
});
