import type { Context } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cdnProxy } from "@/server/apis/cdnProxy";
import type { HonoCtxEnv } from "@/shared/types";

const sourceCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/202104/c_2382709149161_77c61c62.jpg";
const MAX_COVER_BYTES = 10 * 1024 * 1024;

type CoverRow = { content: string } | null;

function coverRow(content: unknown): CoverRow {
  return { content: JSON.stringify(content) };
}

function createContext(
  rows: { active?: CoverRow; historical?: CoverRow } = {},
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
  const context = {
    req: { path: "/cdn/gstone-images/645.jpg" },
    env: {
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

function imageResponse(
  bytes: number[] = [1, 2, 3],
  headers: Record<string, string> = {},
): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": "image/jpeg", ...headers },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("cdnProxy gstone cover fallback", () => {
  it("serves an existing R2 mirror without querying D1 or the source", async () => {
    const mocks = createContext();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([9, 8]));
        controller.close();
      },
    });
    mocks.get.mockResolvedValueOnce({
      body,
      httpMetadata: { contentType: "image/webp" },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array([9, 8]).buffer,
    );
    expect(mocks.get).toHaveBeenCalledWith("gstone-images/645.jpg");
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("fetches an unmirrored active cover, stores it in R2 and returns the image", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    const fetchMock = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await response.arrayBuffer()).toEqual(
      new Uint8Array([1, 2, 3]).buffer,
    );
    expect(fetchMock).toHaveBeenCalledWith(sourceCover, { redirect: "error" });
    expect(mocks.put).toHaveBeenCalledWith(
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      { httpMetadata: { contentType: "image/jpeg" } },
    );
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
  });

  it("falls back to the most recent historical row when no active row has a cover", async () => {
    const mocks = createContext({
      active: null,
      historical: coverRow({ eng_cover_url: sourceCover }),
    });
    const fetchMock = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(sourceCover, { redirect: "error" });
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(String(mocks.prepare.mock.calls[0]?.[0])).toContain("removeDate = 0");
    expect(String(mocks.prepare.mock.calls[1]?.[0])).toContain("removeDate > 0");
    expect(String(mocks.prepare.mock.calls[1]?.[0])).toContain(
      "ORDER BY removeDate DESC",
    );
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

  it("does not follow redirects while fetching the source image", async () => {
    const mocks = createContext({
      active: coverRow({ sch_cover_url: sourceCover }),
    });
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError("redirects are not allowed"));
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledWith(sourceCover, { redirect: "error" });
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
        imageResponse([1], {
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
        controller.enqueue(new Uint8Array([1, 2, 3]));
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
