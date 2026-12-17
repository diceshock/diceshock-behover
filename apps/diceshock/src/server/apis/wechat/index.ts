import db, { accounts, drizzle } from "@lib/db";
import type { Context } from "hono";
import { nanoid } from "nanoid/non-secure";
import { genNickname } from "@/server/utils/auth";
import type { HonoCtxEnv } from "@/shared/types";
import { decryptMessage } from "./crypto";
import { isDuplicate, markProcessed } from "./dedup";
import { handleMenuEvent, handleTextMessage } from "./messageHandler";
import { ERROR_MESSAGES } from "./statusMessages";
import {
  getUserUnionId,
  getWechatAccessToken,
  sendCustomerTextMessage,
} from "./wechatApi";
import { buildEmptyReply, buildTextReply, parseXml } from "./xmlUtils";

function extractCdataContent(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`);
  const match = xml.match(re);
  return match?.[1];
}

export async function wechatVerify(c: Context<HonoCtxEnv>) {
  const { signature, timestamp, nonce, echostr } = c.req.query();
  const token = c.env.WECHAT_MP_TOKEN;

  if (!signature || !timestamp || !nonce || !echostr || !token) {
    console.log("[wechat:verify] missing params", {
      signature: !!signature,
      timestamp: !!timestamp,
      nonce: !!nonce,
      echostr: !!echostr,
      token: !!token,
    });
    return c.text("missing params", 400);
  }

  const items = [token, timestamp, nonce].sort();
  const raw = items.join("");
  const buf = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(raw),
  );
  const hash = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (hash === signature) {
    return c.text(echostr);
  }
  console.log("[wechat:verify] signature mismatch", {
    expected: hash,
    got: signature,
  });
  return c.text("invalid signature", 403);
}

export async function wechatMessage(c: Context<HonoCtxEnv>) {
  const env = c.env;
  const body = await c.req.text();
  const encryptType = c.req.query("encrypt_type");

  console.log("[wechat:msg] received", {
    encryptType,
    bodyLen: body.length,
    body: body.slice(0, 300),
  });

  let msg: Record<string, string>;

  if (encryptType === "aes") {
    const aesKey = env.WECHAT_MP_ENCODING_AES_KEY as string;
    const appId = env.WECHAT_MP_APP_ID as string;

    if (!aesKey || !appId) {
      console.log("[wechat:msg] missing AES config", {
        aesKey: !!aesKey,
        appId: !!appId,
      });
      return c.text(buildEmptyReply());
    }

    const outerXml = parseXml(body);
    const encrypted = outerXml.Encrypt || extractCdataContent(body, "Encrypt");
    if (!encrypted) {
      console.log("[wechat:msg] no Encrypt field in XML");
      return c.text(buildEmptyReply());
    }

    console.log("[wechat:msg] encrypt field", {
      len: encrypted.length,
      first30: encrypted.slice(0, 30),
      last30: encrypted.slice(-30),
      mod4: encrypted.length % 4,
    });

    try {
      const decrypted = await decryptMessage(encrypted, aesKey);
      console.log("[wechat:msg] decrypted ok, len:", decrypted.length);
      msg = parseXml(decrypted);
    } catch (e) {
      console.error("[wechat:msg] decrypt failed:", e);
      console.error("[wechat:msg] encrypted raw (full):", encrypted);
      return c.text(buildEmptyReply());
    }
  } else {
    msg = parseXml(body);
  }

  const toUser = msg.FromUserName;
  const fromUser = msg.ToUserName;

  console.log("[wechat:msg] parsed", {
    msgType: msg.MsgType,
    toUser: !!toUser,
    fromUser: !!fromUser,
    content: msg.Content?.slice(0, 50),
  });

  if (!toUser || !fromUser) {
    return c.text(buildEmptyReply());
  }

  const dedupKey = msg.MsgId || `${msg.FromUserName}:${msg.CreateTime}`;
  if (await isDuplicate(env.KV, dedupKey)) {
    console.log("[wechat:msg] duplicate, skipping:", dedupKey);
    return c.text(buildEmptyReply());
  }
  await markProcessed(env.KV, dedupKey);

  const msgType = msg.MsgType;

  if (msgType !== "text" && msgType !== "event") {
    c.executionCtx.waitUntil(
      sendCustomerTextMessage(env, toUser, ERROR_MESSAGES.TEXT_ONLY),
    );
    return c.text(buildEmptyReply());
  }

  if (msgType === "text") {
    const reply = await handleTextMessage(c, msg);
    console.log("[wechat:msg] reply len:", reply.length);
    return c.body(buildTextReply(toUser, fromUser, reply), 200, {
      "Content-Type": "application/xml",
    });
  }

  if (msgType === "event") {
    const eventType = msg.Event;
    console.log("[wechat:msg] event:", eventType, msg.EventKey);

    if (eventType === "subscribe") {
      c.executionCtx.waitUntil(handleSubscribe(c, toUser));
      return c.text(buildEmptyReply());
    }

    if (eventType === "LOCATION") {
      const lat = msg.Latitude;
      const lng = msg.Longitude;
      const precision = msg.Precision;
      if (lat && lng) {
        c.executionCtx.waitUntil(
          (env.KV as KVNamespace).put(
            `wechat:location:${toUser}`,
            JSON.stringify({ lat, lng, precision, ts: Date.now() }),
            { expirationTtl: 3600 },
          ),
        );
      }
      return c.text(buildEmptyReply());
    }

    if (eventType === "CLICK") {
      const result = await handleMenuEvent(c, msg);
      if (result) {
        return c.body(result.xml, 200, { "Content-Type": "application/xml" });
      }
    }
    return c.text(buildEmptyReply());
  }

  return c.text(buildEmptyReply());
}

export async function handleSubscribe(
  c: Context<HonoCtxEnv>,
  openId: string,
): Promise<void> {
  const env = c.env;
  const tdb = db(env.DB);

  const existing = await tdb
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(
      drizzle.and(
        drizzle.inArray(accounts.provider, ["wechat-mp", "wechat-mp-silent"]),
        drizzle.eq(accounts.providerAccountId, openId),
      ),
    )
    .limit(1);

  if (existing.length > 0) {
    console.log(
      "[wechat:subscribe] user already exists:",
      existing[0].userId.slice(-8),
    );
    const unionId = await getUserUnionId(env, openId);
    if (unionId) {
      // D1 claim is authoritative; only bootstrap it while this openid is
      // still owned by the same enabled user (rechecked in the INSERT).
      await env.DB.prepare(
        `INSERT OR IGNORE INTO wechat_unionid_claims(unionid,user_id,updated_at)
         SELECT ?,?,? WHERE EXISTS (
           SELECT 1 FROM account a JOIN "user" u ON u.id = a.userId
           WHERE a.provider IN ('wechat-mp','wechat-mp-silent')
             AND a.providerAccountId = ? AND a.userId = ? AND u.disabled = 0
         )`,
      )
        .bind(
          unionId,
          existing[0].userId,
          Date.now(),
          openId,
          existing[0].userId,
        )
        .run();
      const claim = await env.DB.prepare(
        "SELECT user_id FROM wechat_unionid_claims WHERE unionid=?",
      )
        .bind(unionId)
        .first<{ user_id: string }>();
      const boundOwner = await env.DB.prepare(
        `SELECT a.userId FROM account a JOIN "user" u ON u.id = a.userId
         WHERE a.provider IN ('wechat-mp','wechat-mp-silent')
           AND a.providerAccountId = ? AND u.disabled = 0`,
      )
        .bind(openId)
        .first<{ userId: string }>();
      if (
        !claim ||
        claim.user_id !== existing[0].userId ||
        boundOwner?.userId !== existing[0].userId
      ) {
        console.error("[wechat:subscribe] unionid ownership conflict", {
          unionId: unionId.slice(-8),
          existingUser: existing[0].userId.slice(-8),
          claimOwner: claim?.user_id?.slice(-8),
        });
        return;
      }
      await putUnionidCache(env, unionId, existing[0].userId);
    }
    await sendWelcomeMessage(env, openId);
    return;
  }

  const unionId = await getUserUnionId(env, openId);

  let userId: string | null = null;
  if (unionId) {
    let claim = await env.DB.prepare(
      "SELECT user_id FROM wechat_unionid_claims WHERE unionid=?",
    )
      .bind(unionId)
      .first<{ user_id: string }>();
    if (!claim) {
      // Legacy bootstrap only from the DB wechat-open link, never from KV.
      const openAccount = await tdb
        .select({ userId: accounts.userId })
        .from(accounts)
        .where(
          drizzle.and(
            drizzle.eq(accounts.provider, "wechat-open"),
            drizzle.eq(accounts.providerAccountId, unionId),
          ),
        )
        .limit(1);
      if (openAccount.length > 0) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO wechat_unionid_claims(unionid,user_id,updated_at)
           VALUES (?,?,?)`,
        )
          .bind(unionId, openAccount[0].userId, Date.now())
          .run();
        claim = await env.DB.prepare(
          "SELECT user_id FROM wechat_unionid_claims WHERE unionid=?",
        )
          .bind(unionId)
          .first<{ user_id: string }>();
      }
    }
    userId = claim?.user_id ?? null;
  }

  if (userId) {
    console.log(
      "[wechat:subscribe] binding via D1 unionid claim:",
      userId.slice(-8),
    );
    const owner = await tdb.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, userId as string),
      columns: { id: true, role: true, disabled: true },
    });
    if (!owner || owner.disabled) return;
    if (owner.role === "admin" || owner.role === "staff") {
      // Adding a new login channel to a privileged account requires explicit
      // admin action; do not bind it automatically from a follow event.
      console.error("[wechat:subscribe] refusing privileged auto-bind", {
        userId: owner.id.slice(-8),
      });
      return;
    }
    const claimSql = unionId
      ? `AND EXISTS (
           SELECT 1 FROM wechat_unionid_claims WHERE unionid=? AND user_id=?
         )`
      : "";
    const bindStatements = [
      env.DB.prepare(
        `INSERT OR IGNORE INTO account("userId",type,provider,"providerAccountId")
         SELECT ?, 'oauth', 'wechat-mp-silent', ?
         WHERE EXISTS (
           SELECT 1 FROM "user" WHERE id=? AND disabled=0
             AND role NOT IN ('admin','staff')
         ) ${claimSql}`,
      ).bind(userId, openId, userId, ...(unionId ? [unionId, userId] : [])),
    ];
    const bindResults = await env.DB.batch(bindStatements);
    const boundOwner = await env.DB.prepare(
      "SELECT userId FROM account WHERE provider='wechat-mp-silent' AND providerAccountId=?",
    )
      .bind(openId)
      .first<{ userId: string }>();
    const claimAfter = unionId
      ? await env.DB.prepare(
          "SELECT user_id FROM wechat_unionid_claims WHERE unionid=?",
        )
          .bind(unionId)
          .first<{ user_id: string }>()
      : null;
    const inserted = (bindResults[0]?.meta?.changes ?? 0) === 1;
    if (
      (!inserted && boundOwner?.userId !== userId) ||
      boundOwner?.userId !== userId ||
      (unionId && claimAfter?.user_id !== userId)
    ) {
      console.error("[wechat:subscribe] bind ownership changed", {
        userId: userId.slice(-8),
        openId: openId.slice(-8),
      });
      return;
    }
    if (unionId) await putUnionidCache(env, unionId, userId);
    await sendWelcomeMessage(env, openId);
    return;
  }

  userId = crypto.randomUUID();
  const nickname = genNickname();
  const uid = nanoid();
  const now = Date.now();

  if (unionId) {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO wechat_unionid_claims(unionid,user_id,updated_at)
         VALUES (?,?,?)`,
      ).bind(unionId, userId, now),
      env.DB.prepare(
        `INSERT INTO "user"(id,name,role,disabled,auth_version)
         SELECT ?,?, 'customer',0,0
         WHERE EXISTS (SELECT 1 FROM wechat_unionid_claims WHERE unionid=? AND user_id=?)`,
      ).bind(userId, nickname, unionId, userId),
      env.DB.prepare(
        `INSERT INTO account("userId",type,provider,"providerAccountId")
         SELECT ?, 'oauth', 'wechat-mp-silent', ?
         WHERE EXISTS (SELECT 1 FROM "user" WHERE id=?)`,
      ).bind(userId, openId, userId),
      env.DB.prepare(
        `INSERT INTO user_info(id,uid,nickname,meta,create_at)
         SELECT ?,?,?,?,?
         WHERE EXISTS (SELECT 1 FROM "user" WHERE id=?)`,
      ).bind(
        userId,
        uid,
        nickname,
        JSON.stringify({ auto_nickname: true }),
        now,
        userId,
      ),
    ]);
    const owner = await env.DB.prepare(
      "SELECT user_id FROM wechat_unionid_claims WHERE unionid=?",
    )
      .bind(unionId)
      .first<{ user_id: string }>();
    if (!owner || owner.user_id !== userId) {
      // Lost the claim race: bind this openId to the winning owner instead.
      const winner = owner?.user_id;
      if (winner) {
        const winnerUser = await tdb.query.users.findFirst({
          where: (u, { eq }) => eq(u.id, winner),
          columns: { role: true, disabled: true },
        });
        if (
          winnerUser &&
          !winnerUser.disabled &&
          winnerUser.role !== "admin" &&
          winnerUser.role !== "staff"
        ) {
          const winnerClaim = await env.DB.prepare(
            "SELECT user_id FROM wechat_unionid_claims WHERE unionid=?",
          )
            .bind(unionId)
            .first<{ user_id: string }>();
          if (winnerClaim?.user_id !== winner) return;
          await env.DB.prepare(
            `INSERT OR IGNORE INTO account("userId",type,provider,"providerAccountId")
             SELECT ?, 'oauth', 'wechat-mp-silent', ?
             WHERE EXISTS (
               SELECT 1 FROM "user" WHERE id=? AND disabled=0
                 AND role NOT IN ('admin','staff')
             )
             AND EXISTS (
               SELECT 1 FROM wechat_unionid_claims WHERE unionid=? AND user_id=?
             )`,
          )
            .bind(winner, openId, winner, unionId, winner)
            .run();
          const bound = await env.DB.prepare(
            "SELECT userId FROM account WHERE provider='wechat-mp-silent' AND providerAccountId=?",
          )
            .bind(openId)
            .first<{ userId: string }>();
          if (bound?.userId !== winner) return;
          await putUnionidCache(env, unionId, winner);
        }
      }
      return;
    }
  } else {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO "user"(id,name,role,disabled,auth_version)
         VALUES (?,?, 'customer',0,0)`,
      ).bind(userId, nickname),
      env.DB.prepare(
        `INSERT INTO account("userId",type,provider,"providerAccountId")
         VALUES (?, 'oauth', 'wechat-mp-silent', ?)`,
      ).bind(userId, openId),
      env.DB.prepare(
        `INSERT INTO user_info(id,uid,nickname,meta,create_at)
         VALUES (?,?,?,?,?)`,
      ).bind(
        userId,
        uid,
        nickname,
        JSON.stringify({ auto_nickname: true }),
        now,
      ),
    ]);
  }

  const createdAccount = await env.DB.prepare(
    "SELECT userId FROM account WHERE provider='wechat-mp-silent' AND providerAccountId=?",
  )
    .bind(openId)
    .first<{ userId: string }>();
  const finalClaim = unionId
    ? await env.DB.prepare(
        "SELECT user_id FROM wechat_unionid_claims WHERE unionid=?",
      )
        .bind(unionId)
        .first<{ user_id: string }>()
    : null;
  if (
    createdAccount?.userId !== userId ||
    (unionId && finalClaim?.user_id !== userId)
  )
    return;

  if (unionId) await putUnionidCache(env, unionId, userId);

  console.log("[wechat:subscribe] created user on follow:", {
    userId: userId.slice(-8),
    openId: openId.slice(-8),
    unionId: unionId?.slice(-8) || "none",
    uid,
  });

  await sendWelcomeMessage(env, openId);
}

async function putUnionidCache(
  env: { KV: KVNamespace },
  unionId: string,
  userId: string,
) {
  try {
    await env.KV.put(`unionid:${unionId}`, userId, {
      expirationTtl: 86400 * 365,
    });
  } catch (error) {
    console.error("[wechat:subscribe] unionid cache write failed", error);
  }
}

const WELCOME_MESSAGE = `Welcome to Diceshock!
欢迎关注骰子奇兵!

I'm the AI assistant. Send me a message anytime.
我是 AI 助手，随时发消息给我。

Default: Simplified Chinese / Guanggu Store
默认: 简体中文 / 光谷店

To change language or store, just tell me:
切换语言或店铺，直接告诉我:
- "Switch to English"
- "日本語に切換"
- "切换到街道口店"

Available / 可用:
- Board game search 桌游查询
- Session booking 约局
- Mahjong rankings 日麻排行
- Membership info 会员信息`;

async function sendWelcomeMessage(
  env: {
    KV: KVNamespace;
    WECHAT_MP_APP_ID: string;
    WECHAT_MP_APP_SECRET: string;
  },
  openId: string,
): Promise<void> {
  try {
    await sendCustomerTextMessage(env, openId, WELCOME_MESSAGE);
    console.log("[wechat:subscribe] welcome message sent");
  } catch (e) {
    console.error("[wechat:subscribe] failed to send welcome:", e);
  }
}

const WECHAT_MENU = {
  button: [
    {
      type: "view",
      name: "会员中心",
      url: "https://diceshock.com/me",
    },
    {
      name: "快捷功能",
      sub_button: [
        { type: "click", name: "桌游库存", key: "MENU_INVENTORY" },
        { type: "click", name: "日麻战绩", key: "MENU_RIICHI" },
        { type: "click", name: "约局", key: "MENU_ACTIVES" },
      ],
    },
    {
      name: "帮助/Help",
      sub_button: [
        { type: "click", name: "如何使用", key: "MENU_HELP" },
        { type: "click", name: "设置语言 Language", key: "MENU_LANGUAGE" },
        { type: "click", name: "切换店铺 Store", key: "MENU_STORE_SWITCH" },
        { type: "click", name: "进入店铺", key: "MENU_STORE" },
      ],
    },
  ],
};

export async function wechatCreateMenu(c: Context<HonoCtxEnv>) {
  const env = c.env;
  try {
    const token = await getWechatAccessToken(env);
    const url = `https://diceshock.com/wx-proxy/cgi-bin/menu/create?access_token=${token}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(WECHAT_MENU),
    });
    const data = (await res.json()) as { errcode: number; errmsg: string };
    if (data.errcode !== 0) {
      return c.json({ error: `${data.errcode} ${data.errmsg}` }, 500);
    }
    return c.json({ success: true, message: "Menu created" });
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
}
