import type { Context } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cdnProxy } from "@/server/apis/cdnProxy";
import type { HonoCtxEnv } from "@/shared/types";

const sourceCover =
  "https://oss.gstonegames.com/static/image/gameimgZh/202104/c_2382709149161_77c61c62.jpg";

function createContext(content: unknown) {
  const first = vi.fn().mockResolvedValue({ content: JSON.stringify(content) });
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

afterEach(() => vi.unstubAllGlobals());

describe("cdnProxy gstone cover fallback", () => {
  it("fetches an unmirrored cover, stores it in R2 and returns the image", async () => {
    const mocks = createContext({ sch_cover_url: sourceCover });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toContain("max-age=31536000");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array([1, 2, 3]).buffer);
    expect(fetchMock).toHaveBeenCalledWith(sourceCover);
    expect(mocks.put).toHaveBeenCalledWith(
      "gstone-images/645.jpg",
      expect.any(ArrayBuffer),
      { httpMetadata: { contentType: "image/jpeg" } },
    );
  });

  it("does not fetch an untrusted source URL", async () => {
    const mocks = createContext({
      sch_cover_url: "https://oss.gstonegames.com.evil.test/cover.jpg",
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toMatch(/^image\//);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("returns 404 when the source image cannot be loaded", async () => {
    const mocks = createContext({ sch_cover_url: sourceCover });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("no", { status: 502 })),
    );

    const response = await cdnProxy(mocks.context);

    expect(response.status).toBe(404);
    expect(mocks.put).not.toHaveBeenCalled();
  });
});
