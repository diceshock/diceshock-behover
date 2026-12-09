import dbFactory, { drizzle, userInfoTable } from "@lib/db";
import type { Context } from "hono";
import type { HonoCtxEnv } from "@/shared/types";
import { CDN_BASE, cfAvatarUrl } from "@/shared/utils/cfImage";

const AVATAR_PREFIX = "avatars/";
const MAX_AVATAR_SIZE = 2 * 1024 * 1024;

/**
 * Detect the image type from the file header. WeChat's chooseAvatar upload
 * sometimes arrives without a usable MIME type, so the bytes are authoritative.
 */
function imageType(bytes: Uint8Array): { mime: string; ext: string } | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return { mime: "image/jpeg", ext: ".jpg" };
  if (
    bytes.length >= 8 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every(
      (value, index) => bytes[index] === value,
    )
  )
    return { mime: "image/png", ext: ".png" };
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  )
    return { mime: "image/webp", ext: ".webp" };
  return null;
}

export default async function avatarUpload(c: Context<HonoCtxEnv>) {
  // @ts-expect-error // Hono variable not typed in this route
  const session = c.get("authSession") as
    | { user?: { id?: string } }
    | undefined;
  const userId = session?.user?.id;
  if (!userId) {
    return c.json({ error: "未登录" }, 401);
  }

  return avatarUploadForUser(c, userId);
}

/** Shared by the web session route and the miniapp Bearer-token route. */
export async function avatarUploadForUser(
  c: Context<HonoCtxEnv>,
  userId: string,
) {
  const formData = await c.req.formData();
  const file = formData.get("file");

  if (!file || !(file instanceof File)) {
    return c.json({ error: "未选择文件" }, 400);
  }

  if (file.size > MAX_AVATAR_SIZE) {
    return c.json({ error: "头像大小不能超过 2MB" }, 400);
  }

  const arrayBuffer = await file.arrayBuffer();
  const uint8 = new Uint8Array(arrayBuffer);
  const type = imageType(uint8);
  if (!type) return c.json({ error: "仅支持 JPG、PNG、WebP 格式" }, 400);

  const moderationPassed = await moderateImage(c.env.AI, uint8);
  if (!moderationPassed) {
    return c.json({ error: "图片内容不合规，请更换头像" }, 400);
  }

  const id = crypto.randomUUID();
  const key = `${AVATAR_PREFIX}${userId}/${id}${type.ext}`;

  await c.env.R2.put(key, uint8, {
    httpMetadata: { contentType: type.mime },
  });

  const rawUrl = `${CDN_BASE}${key}`;
  const avatarUrl = cfAvatarUrl(rawUrl);

  const tdb = dbFactory(c.env.DB);
  await tdb
    .update(userInfoTable)
    .set({ avatar_url: rawUrl })
    .where(drizzle.eq(userInfoTable.id, userId));

  await c.env.R2.delete(`card/avatar/${userId}.png`).catch(() => {});

  return c.json({ url: avatarUrl, rawUrl });
}

async function moderateImage(ai: Ai, imageData: Uint8Array): Promise<boolean> {
  try {
    const result = (await ai.run("@cf/microsoft/resnet-50", {
      image: [...imageData],
    })) as { result?: Array<{ label: string; score: number }> };

    const classifications = result.result ?? [];

    const nsfwKeywords = [
      "bikini",
      "brassiere",
      "miniskirt",
      "maillot",
      "swimsuit",
    ];

    const nsfwScore = classifications
      .filter((c) =>
        nsfwKeywords.some((kw) => c.label.toLowerCase().includes(kw)),
      )
      .reduce((max, c) => Math.max(max, c.score), 0);

    if (nsfwScore > 0.7) {
      return false;
    }

    return true;
  } catch (error) {
    // fail-open: AI moderation failure should not block avatar upload
    console.error("Avatar moderation error:", error);
    return true;
  }
}
