import type { Context } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cdnProxy } from "@/server/apis/cdnProxy";
import { boardGameCoverVersion } from "@/server/utils/boardGameCover";
import type { HonoCtxEnv } from "@/shared/types";

const sourceCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/202104/c_2382709149161_77c61c62.jpg";
const previewSourceCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/preview.jpg";
const sourceVersion = boardGameCoverVersion(sourceCover);
const jpegBytes = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];
const pngBytes = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0];
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const PRODUCTION_AUTH_URL = "https://diceshock.com";
const PREVIEW_AUTH_URL = "https://diceshock-behover-preview.hndppt.workers.dev";

type CoverRow = { content: string } | null;

function coverRow(content: unknown): CoverRow {
  return { content: JSON.stringify(content) };
}

function createContext(
  rows: { active?: CoverRow; historical?: CoverRow } = {},
  version?: string,
  authUrl = PRODUCTION_AUTH_URL,
) {
  const first = vi
    .fn()
    .mockResolvedValueOnce(rows.active ?? null)
    .mockResolvedValueOnce(rows.historical ?? null);
  const bind = vi.fn().mockReturnValue({ first });
  const prepare = vi.fn().mockReturnValue({ bind });
  const get = vi.fn().mockResolvedValue(null);
  const put = vi.fn().mockResolvedValue(undefined);
  const text = vi.fn(
    (body: string, status: number) => new Response(body, { status }),
  );
  const url = new URL("http://example.test/cdn/gstone-images/645.jpg");
  if (version) url.searchParams.set("v", version);
  const context = {
    req: { path: "/cdn/gstone-images/645.jpg", url: url.toString() },
    env: {
      AUTH_URL: authUrl,
      DB: { prepare },
      R2: { get, put },
    },
    text,
  };
  return {
    context: context as unknown as Context<HonoCtxEnv>,
    prepare,
    bind,
    first,
    get,
    put,
    text,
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
  options: { contentType?: string; version?: string } = {},
) {
  return {
    body: streamOf(bytes),
    httpMetadata: { contentType: options.contentType ?? "image/jpeg" },
    ...(options.version
      ? { customMetadata: { coverVersion: options.version } }
      : {}),
  };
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

afterEach(() => vi.unstubAllGlobals());

describe("cdnProxy gstone cover mirror", () => {
  it("serves a versioned R2 mirror without querying D1 or the source", async () => {
    const mocks = createContext({}, sourceVersion);
    mocks.get.mockResolvedValueOnce(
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
    expect(mocks.get).toHaveBeenCalledWith("gstone-images/645.jpg");
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("keeps serving an existing legacy mirror for unversioned requests", async () => {
    const mocks = createContext();
    mocks.get.mockResolvedValueOnce(storedObject());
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
    mocks.get.mockResolvedValueOnce(storedObject([9]));
    const fetchMock = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array(jpegBytes).buffer,
    );
    expect(fetchMock).toHaveBeenCalledWith(sourceCover, {
      redirect: "manual",
    });
    expect(mocks.put).toHaveBeenCalledWith(
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: sourceVersion },
      },
    );
  });

  it("normalizes source URLs consistently across the resolver and CDN", async () => {
    const specialSource = "https://oss.gstonegames.com/封 面.jpg";
    const specialVersion = boardGameCoverVersion(specialSource);
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: specialSource }) },
      specialVersion,
    );
    mocks.get.mockResolvedValueOnce(storedObject([9]));
    const fetchMock = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(specialVersion).toBe(
      boardGameCoverVersion(new URL(specialSource).toString()),
    );
    expect(fetchMock).toHaveBeenCalledWith(new URL(specialSource).toString(), {
      redirect: "manual",
    });
    expect(mocks.put).toHaveBeenCalledWith(
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: specialVersion },
      },
    );
  });

  it("does not refresh a legacy mirror for a version that is not current, and uses no-store", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      "deadbeef",
    );
    mocks.get.mockResolvedValueOnce(storedObject([9]));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([9]).buffer);
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("retries a failed refresh, does not cache the old mirror in the meantime, then refreshes on recovery", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mocks.get.mockImplementation(async () => storedObject([9]));
    mocks.first.mockResolvedValue({
      content: JSON.stringify({ sch_cover_url: sourceCover }),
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
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: sourceVersion },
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
    expect(fetchMock).toHaveBeenCalledWith(sourceCover, {
      redirect: "manual",
    });
    expect(mocks.put).toHaveBeenCalledWith(
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: sourceVersion },
      },
    );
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
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { coverVersion: sourceVersion },
      },
    );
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

  it("serves an existing mirror with no-store when D1 throws during version validation", async () => {
    const mocks = createContext(
      { active: coverRow({ sch_cover_url: sourceCover }) },
      sourceVersion,
    );
    mocks.get.mockResolvedValueOnce(storedObject([9]));
    mocks.first.mockReset().mockRejectedValue(new Error("D1 unavailable"));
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
    expect(fetchMock).toHaveBeenCalledWith(sourceCover, {
      redirect: "manual",
    });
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
