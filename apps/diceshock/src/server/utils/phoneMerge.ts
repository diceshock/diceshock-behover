import { trpgMergeStatements } from "../services/trpg/mergeAccount";
/**
 * Account merge system.
 *
 * Two merge triggers:
 * 1. Phone: phone number is the logical unique identity across all platforms.
 * 2. Unionid: WeChat's cross-platform identity (Open Platform + MP share the same unionid).
 *
 * When a match is detected, the "acting" (target) account absorbs the old (source) account:
 * credentials copied, data migrated, old account disabled.
 *
 * KV key: `admin_phones` — JSON string[] of admin phone numbers
 */

import db, {
  accounts,
  activeRegistrationsTable,
  activesTable,
  mahjongRegistrationsTable,
  tableOccupancyTable,
  type UserRole,
  userBadgesTable,
  userBusinessCardTable,
  userCredentialsTable,
  userInfoTable,
  userMembershipPlansTable,
  userNotificationsTable,
  userPreferencesTable,
  users,
} from "@lib/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { rolePriority } from "./rolePriority";

export const ADMIN_PHONES_KV_KEY = "admin_phones";

export interface MergeResult {
  merged: boolean;
  /** IDs of accounts that were merged (disabled) */
  mergedUserIds: string[];
  /** Final role after merge */
  role: string;
}

// ---------------------------------------------------------------------------
// Shared merge loop — moves all data from sourceUserIds into targetUserId
// ---------------------------------------------------------------------------

async function mergeUsersInto(
  DB: D1Database,
  targetUserId: string,
  sourceUserIds: string[],
): Promise<{ mergedUserIds: string[]; highestRole: string }> {
  const d = db(DB);
  const mergedUserIds: string[] = [];

  const targetUser = await d.query.users.findFirst({
    where: (u, { eq }) => eq(u.id, targetUserId),
    columns: { role: true, disabled: true },
  });
  if (!targetUser || targetUser.disabled)
    throw new Error("目标账号已停用，不能参与账号合并");
  let highestRole: string = targetUser.role ?? "customer";

  if (sourceUserIds.length === 0) return { mergedUserIds: [], highestRole };

  const sourceUsers = await d
    .select({
      id: users.id,
      role: users.role,
      disabled: users.disabled,
    })
    .from(users)
    .where(inArray(users.id, sourceUserIds));
  if (sourceUsers.length !== sourceUserIds.length)
    throw new Error("待合并账号不存在");
  if (sourceUsers.some((user) => user.disabled))
    throw new Error("停用账号不能参与账号合并");
  for (const source of sourceUsers) {
    if (rolePriority(source.role) > rolePriority(highestRole))
      highestRole = source.role;
  }

  const targetInfo = await d.query.userInfoTable.findFirst({
    where: (ui, { eq }) => eq(ui.id, targetUserId),
  });
  const targetCard = await d.query.userBusinessCardTable.findFirst({
    where: (bc, { eq }) => eq(bc.id, targetUserId),
  });
  const targetMahjong = await d.query.mahjongRegistrationsTable.findFirst({
    where: (mr, { eq }) => eq(mr.user_id, targetUserId),
    columns: { user_id: true },
  });
  const targetCredential = await d.query.userCredentialsTable.findFirst({
    where: (cred, { eq }) => eq(cred.user_id, targetUserId),
    columns: { user_id: true },
  });
  const targetAccounts = await d
    .select({
      provider: accounts.provider,
      providerAccountId: accounts.providerAccountId,
    })
    .from(accounts)
    .where(eq(accounts.userId, targetUserId));
  const targetActiveIds = new Set(
    (
      await d
        .select({ active_id: activeRegistrationsTable.active_id })
        .from(activeRegistrationsTable)
        .where(eq(activeRegistrationsTable.user_id, targetUserId))
    ).map((row) => row.active_id),
  );

  const sourceInfos = await d
    .select()
    .from(userInfoTable)
    .where(inArray(userInfoTable.id, sourceUserIds));
  const sourceCards = await d
    .select()
    .from(userBusinessCardTable)
    .where(inArray(userBusinessCardTable.id, sourceUserIds));
  const sourceMahjong = await d
    .select({ user_id: mahjongRegistrationsTable.user_id })
    .from(mahjongRegistrationsTable)
    .where(inArray(mahjongRegistrationsTable.user_id, sourceUserIds));
  const sourceAccounts = await d
    .select({
      userId: accounts.userId,
      provider: accounts.provider,
      providerAccountId: accounts.providerAccountId,
    })
    .from(accounts)
    .where(inArray(accounts.userId, sourceUserIds));
  const sourceCredentials = await d
    .select({ user_id: userCredentialsTable.user_id })
    .from(userCredentialsTable)
    .where(inArray(userCredentialsTable.user_id, sourceUserIds));
  const sourceActiveRegs = await d
    .select({
      id: activeRegistrationsTable.id,
      user_id: activeRegistrationsTable.user_id,
      active_id: activeRegistrationsTable.active_id,
    })
    .from(activeRegistrationsTable)
    .where(inArray(activeRegistrationsTable.user_id, sourceUserIds));

  const info = targetInfo ? { ...targetInfo } : null;
  let card = targetCard ? { ...targetCard } : null;
  let hasMahjong = Boolean(targetMahjong);
  let hasCredential = Boolean(targetCredential);
  let infoChanged = false;
  let runningPoints = info?.points ?? 0;
  const targetAccountKeys = new Set(
    targetAccounts.map((a) => `${a.provider}:${a.providerAccountId}`),
  );

  // Every write is collected first and executed in one D1 batch, so a failure
  // cannot leave a half-migrated account (the previous implementation awaited
  // each statement separately).
  type BatchStatement = Parameters<typeof d.batch>[0][number];
  const statements: BatchStatement[] = [];
  const push = (statement: BatchStatement) => statements.push(statement);

  for (const sourceUserId of sourceUserIds) {
    console.log("[mergeUsersInto] merging", sourceUserId, "→", targetUserId);

    // a. Move accounts → targetUserId (handle PK conflicts)
    for (const account of sourceAccounts.filter(
      (a) => a.userId === sourceUserId,
    )) {
      const key = `${account.provider}:${account.providerAccountId}`;
      if (targetAccountKeys.has(key)) {
        push(
          d
            .delete(accounts)
            .where(
              and(
                eq(accounts.userId, sourceUserId),
                eq(accounts.provider, account.provider),
                eq(accounts.providerAccountId, account.providerAccountId),
              ),
            ),
        );
      } else {
        targetAccountKeys.add(key);
      }
    }
    push(
      d
        .update(accounts)
        .set({ userId: targetUserId })
        .where(eq(accounts.userId, sourceUserId)),
    );

    // b. Move table_occupancy
    push(
      d
        .update(tableOccupancyTable)
        .set({ user_id: targetUserId })
        .where(eq(tableOccupancyTable.user_id, sourceUserId)),
    );

    // c. Move membership plans
    push(
      d
        .update(userMembershipPlansTable)
        .set({ user_id: targetUserId })
        .where(eq(userMembershipPlansTable.user_id, sourceUserId)),
    );

    // d. Move mahjong registration; later sources are dropped when the target
    // already has one (user_id is unique).
    if (sourceMahjong.some((row) => row.user_id === sourceUserId)) {
      if (hasMahjong) {
        push(
          d
            .delete(mahjongRegistrationsTable)
            .where(eq(mahjongRegistrationsTable.user_id, sourceUserId)),
        );
      } else {
        push(
          d
            .update(mahjongRegistrationsTable)
            .set({ user_id: targetUserId })
            .where(eq(mahjongRegistrationsTable.user_id, sourceUserId)),
        );
        hasMahjong = true;
      }
    }

    // e. Merge business card (fill missing; move once, then merge fields)
    const sourceCard = sourceCards.find((row) => row.id === sourceUserId);
    if (sourceCard) {
      if (card) {
        const cardUpdates: {
          wechat?: string | null;
          qq?: string | null;
          custom_content?: string | null;
        } = {};
        if (!card.wechat && sourceCard.wechat) {
          cardUpdates.wechat = sourceCard.wechat;
          card.wechat = sourceCard.wechat;
        }
        if (!card.qq && sourceCard.qq) {
          cardUpdates.qq = sourceCard.qq;
          card.qq = sourceCard.qq;
        }
        if (!card.custom_content && sourceCard.custom_content) {
          cardUpdates.custom_content = sourceCard.custom_content;
          card.custom_content = sourceCard.custom_content;
        }
        if (Object.keys(cardUpdates).length > 0)
          push(
            d
              .update(userBusinessCardTable)
              .set(cardUpdates)
              .where(eq(userBusinessCardTable.id, targetUserId)),
          );
        push(
          d
            .delete(userBusinessCardTable)
            .where(eq(userBusinessCardTable.id, sourceUserId)),
        );
      } else {
        push(
          d
            .update(userBusinessCardTable)
            .set({ id: targetUserId })
            .where(eq(userBusinessCardTable.id, sourceUserId)),
        );
        card = { ...sourceCard, id: targetUserId };
      }
    }

    // f. Move TRPG registrations, host sessions, access and tokens.
    for (const statement of trpgMergeStatements(
      d,
      sourceUserId,
      targetUserId,
    )) {
      push(statement as BatchStatement);
    }

    // g. Move player-organized actives and their registrations.
    for (const registration of sourceActiveRegs.filter(
      (row) => row.user_id === sourceUserId,
    )) {
      if (targetActiveIds.has(registration.active_id)) {
        push(
          d
            .delete(activeRegistrationsTable)
            .where(eq(activeRegistrationsTable.id, registration.id)),
        );
      } else {
        push(
          d
            .update(activeRegistrationsTable)
            .set({ user_id: targetUserId })
            .where(eq(activeRegistrationsTable.id, registration.id)),
        );
        targetActiveIds.add(registration.active_id);
      }
    }
    push(
      d
        .update(activesTable)
        .set({ creator_id: targetUserId })
        .where(eq(activesTable.creator_id, sourceUserId)),
    );

    // h. Keep in-app notifications.
    push(
      d
        .update(userNotificationsTable)
        .set({ user_id: targetUserId })
        .where(eq(userNotificationsTable.user_id, sourceUserId)),
    );

    // i. Password credentials: keep the target's if both exist.
    if (sourceCredentials.some((row) => row.user_id === sourceUserId)) {
      if (hasCredential) {
        push(
          d
            .delete(userCredentialsTable)
            .where(eq(userCredentialsTable.user_id, sourceUserId)),
        );
      } else {
        push(
          d
            .update(userCredentialsTable)
            .set({ user_id: targetUserId })
            .where(eq(userCredentialsTable.user_id, sourceUserId)),
        );
        hasCredential = true;
      }
    }

    // j. Merge user_info fields (fill missing on target, sum points).
    const sourceInfo = sourceInfos.find((row) => row.id === sourceUserId);
    if (info && sourceInfo) {
      if (!info.nickname && sourceInfo.nickname) {
        info.nickname = sourceInfo.nickname;
        infoChanged = true;
      }
      if (!info.avatar_url && sourceInfo.avatar_url) {
        info.avatar_url = sourceInfo.avatar_url;
        infoChanged = true;
      }
      if (!info.preferred_store_id && sourceInfo.preferred_store_id) {
        info.preferred_store_id = sourceInfo.preferred_store_id;
        infoChanged = true;
      }
      if (!info.preferred_locale && sourceInfo.preferred_locale) {
        info.preferred_locale = sourceInfo.preferred_locale;
        infoChanged = true;
      }
      if (sourceInfo.points && sourceInfo.points > 0) {
        runningPoints += sourceInfo.points;
        info.points = runningPoints;
        infoChanged = true;
      }
    }

    // k. Disable the source account and remove its profile. The old JWT is
    // rejected by currentAccount() and the middleware will not recreate it.
    push(
      d
        .update(users)
        .set({ name: "[merged]", role: "customer", disabled: true })
        .where(eq(users.id, sourceUserId)),
    );
    push(d.delete(userInfoTable).where(eq(userInfoTable.id, sourceUserId)));

    mergedUserIds.push(sourceUserId);
  }

  if (info && infoChanged)
    push(
      d
        .update(userInfoTable)
        .set({
          nickname: info.nickname,
          avatar_url: info.avatar_url,
          preferred_store_id: info.preferred_store_id,
          preferred_locale: info.preferred_locale,
          points: runningPoints,
        })
        .where(eq(userInfoTable.id, targetUserId)),
    );
  if (highestRole !== targetUser.role)
    push(
      d
        .update(users)
        .set({ role: highestRole as UserRole })
        .where(eq(users.id, targetUserId)),
    );

  await d.batch(statements as unknown as Parameters<typeof d.batch>[0]);

  // Nice-to-have tables are merged after the critical transaction; they may be
  // absent in older environments and must not abort the account move.
  for (const sourceUserId of sourceUserIds) {
    try {
      await d
        .update(userBadgesTable)
        .set({ user_id: targetUserId })
        .where(eq(userBadgesTable.user_id, sourceUserId));
    } catch {
      // user_badges table may not be migrated yet
    }
    try {
      await d
        .update(userPreferencesTable)
        .set({ user_id: targetUserId })
        .where(eq(userPreferencesTable.user_id, sourceUserId));
    } catch {
      // user_preferences table may not be migrated yet
    }
  }

  return { mergedUserIds, highestRole };
}

// ---------------------------------------------------------------------------
// Phone-based merge
// ---------------------------------------------------------------------------

/**
 * Merge one known account into another (used by the miniapp phone login when
 * the bound WeChat account is not the member that owns the verified phone).
 * All data and accounts move to `targetUserId`, and the strongest role wins.
 */
export async function mergeUserInto(
  DB: D1Database,
  targetUserId: string,
  sourceUserId: string,
): Promise<MergeResult> {
  if (targetUserId === sourceUserId)
    return { merged: false, mergedUserIds: [], role: "customer" };

  const d = db(DB);
  const [target, source] = await Promise.all([
    d.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, targetUserId),
      columns: { disabled: true },
    }),
    d.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, sourceUserId),
      columns: { disabled: true },
    }),
  ]);
  if (!target || target.disabled || !source || source.disabled)
    throw new Error("停用账号不能参与账号合并");

  const { mergedUserIds, highestRole } = await mergeUsersInto(
    DB,
    targetUserId,
    [sourceUserId],
  );
  await d
    .update(users)
    .set({ role: highestRole as UserRole })
    .where(eq(users.id, targetUserId));

  return {
    merged: mergedUserIds.length > 0,
    mergedUserIds,
    role: highestRole,
  };
}

/**
 * Merge all accounts sharing the given phone number into `targetUserId`.
 * Call AFTER the phone has been verified (SMS code confirmed).
 */
export async function mergeByPhone(
  DB: D1Database,
  KV: KVNamespace,
  targetUserId: string,
  phone: string,
): Promise<MergeResult> {
  const d = db(DB);

  // Find all other enabled users with the same phone. Disabled accounts must
  // never be merged in: their highest role would otherwise be inherited.
  const sourceInfos = await d
    .select({ id: userInfoTable.id })
    .from(userInfoTable)
    .innerJoin(users, eq(users.id, userInfoTable.id))
    .where(
      and(
        eq(userInfoTable.phone, phone),
        sql`${userInfoTable.id} <> ${targetUserId}`,
        eq(users.disabled, false),
      ),
    );

  // Also find via account table (SMS provider)
  const sourceAccounts = await d
    .select({ userId: accounts.userId })
    .from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .where(
      and(
        eq(accounts.provider, "SMS"),
        eq(accounts.providerAccountId, phone),
        sql`${accounts.userId} <> ${targetUserId}`,
        eq(users.disabled, false),
      ),
    );

  const sourceUserIds = [
    ...new Set([
      ...sourceInfos.map((s) => s.id),
      ...sourceAccounts.map((s) => s.userId),
    ]),
  ];

  if (sourceUserIds.length === 0) {
    // No merge needed, just check admin phones
    const targetUser = await d.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, targetUserId),
      columns: { role: true },
    });
    const finalRole = await resolveAdminRole(
      KV,
      phone,
      targetUser?.role ?? "customer",
    );
    if (finalRole !== targetUser?.role) {
      await d
        .update(users)
        .set({ role: finalRole as UserRole })
        .where(eq(users.id, targetUserId));
    }
    return { merged: false, mergedUserIds: [], role: finalRole };
  }

  const { mergedUserIds, highestRole } = await mergeUsersInto(
    DB,
    targetUserId,
    sourceUserIds,
  );

  // Resolve final role (admin phones override)
  const finalRole = await resolveAdminRole(KV, phone, highestRole);

  // Apply final role to target
  await d
    .update(users)
    .set({ role: finalRole as UserRole })
    .where(eq(users.id, targetUserId));

  return { merged: mergedUserIds.length > 0, mergedUserIds, role: finalRole };
}

// ---------------------------------------------------------------------------
// Unionid-based merge (WeChat Open Platform ↔ WeChat MP)
// ---------------------------------------------------------------------------

const _WECHAT_PROVIDERS = ["wechat-open", "wechat-mp", "wechat-mp-silent"];

/**
 * Merge all accounts sharing the given WeChat unionid into `targetUserId`.
 * Call in the JWT callback when a WeChat login provides a unionid that maps
 * to a different existing user.
 *
 * This does the same full data merge as phone-based merge — not just moving
 * the account row, but transferring all user data, merging fields, and
 * disabling the source user.
 */
export async function mergeByUnionid(
  DB: D1Database,
  KV: KVNamespace,
  targetUserId: string,
  unionid: string,
): Promise<MergeResult> {
  const d = db(DB);

  // Find all WeChat account rows with the same providerAccountId (openid)
  // that belong to a different user. Unionid is stored in KV, but we look up
  // via the KV mapping: `unionid:<unionid>` → userId.
  // However, KV only has the first user that claimed it. To be thorough, also
  // check accounts table: all WeChat accounts where providerAccountId matches
  // any openid linked to this unionid. The safest approach: find the KV user
  // and also scan accounts for same-unionid users.

  const existingUserId = await KV.get(`unionid:${unionid}`);

  // Collect source user IDs (any user associated with this unionid, excluding target)
  const sourceUserIdSet = new Set<string>();

  if (existingUserId && existingUserId !== targetUserId) {
    sourceUserIdSet.add(existingUserId);
  }

  // Also scan: any wechat account rows whose providerAccountId is in accounts
  // that belong to a different user who has the same unionid stored.
  // Since unionid→userId is in KV (1:1), the KV lookup is sufficient for now.
  // But there could be stale accounts from before KV was set up.
  // Check all wechat provider accounts for the target, get their openids,
  // and see if any OTHER user also has a wechat account (cross-platform scenario).
  // The definitive approach: target's wechat accounts all share the same unionid.
  // Any other user with a wechat account whose openid maps to same unionid should merge.
  // Since we don't store unionid in DB (it's in KV), we rely on:
  //   - KV `unionid:<unionid>` → the "original" user
  //   - If that original user != target → merge

  const sourceUserIds = [...sourceUserIdSet];
  const enabledSourceUsers =
    sourceUserIds.length > 0
      ? await d
          .select({ id: users.id })
          .from(users)
          .where(
            and(inArray(users.id, sourceUserIds), eq(users.disabled, false)),
          )
      : [];
  const enabledSourceUserIds = enabledSourceUsers.map((user) => user.id);

  if (enabledSourceUserIds.length === 0) {
    // Nothing to merge — just ensure KV points to target
    await KV.put(`unionid:${unionid}`, targetUserId, {
      expirationTtl: 86400 * 365,
    });
    const targetUser = await d.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, targetUserId),
      columns: { role: true },
    });
    return {
      merged: false,
      mergedUserIds: [],
      role: targetUser?.role ?? "customer",
    };
  }

  console.log("[mergeByUnionid] merging", {
    targetUserId: targetUserId.slice(-8),
    sourceUserIds: enabledSourceUserIds.map((id) => id.slice(-8)),
    unionid: unionid.slice(0, 8),
  });

  const { mergedUserIds, highestRole } = await mergeUsersInto(
    DB,
    targetUserId,
    enabledSourceUserIds,
  );

  // After unionid merge, check if target has a phone → resolve admin role
  const targetInfo = await d.query.userInfoTable.findFirst({
    where: (ui, { eq }) => eq(ui.id, targetUserId),
    columns: { phone: true },
  });
  let finalRole = highestRole;
  if (targetInfo?.phone) {
    finalRole = await resolveAdminRole(KV, targetInfo.phone, highestRole);
  }

  // Apply final role
  await d
    .update(users)
    .set({ role: finalRole as UserRole })
    .where(eq(users.id, targetUserId));

  // Update KV to point unionid → target
  await KV.put(`unionid:${unionid}`, targetUserId, {
    expirationTtl: 86400 * 365,
  });

  return { merged: mergedUserIds.length > 0, mergedUserIds, role: finalRole };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Check if phone is in admin list; return highest of current role vs admin.
 */
async function resolveAdminRole(
  KV: KVNamespace,
  phone: string,
  currentRole: string,
): Promise<string> {
  const adminPhonesRaw = await KV.get(ADMIN_PHONES_KV_KEY);
  if (!adminPhonesRaw) return currentRole;

  try {
    const adminPhones: string[] = JSON.parse(adminPhonesRaw);
    if (adminPhones.includes(phone)) {
      return "admin";
    }
  } catch {
    // Malformed KV value, ignore
  }
  return currentRole;
}
