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
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { rolePriority } from "./rolePriority";

export const ADMIN_PHONES_KV_KEY = "admin_phones";

/**
 * A failed transaction assertion inserts ok=0, which violates this CHECK and
 * aborts the entire D1 batch (rolling back every earlier write).
 */
const accountMergeAssertions = sqliteTable("account_merge_assertions", {
  ok: integer("ok").notNull(),
});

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
  options: {
    /** Final role from an external source (admin phone list). */
    finalRole?: string;
    bindAccount?: { provider: string; openid: string };
    claimPhone?: string;
    /** Verified phone that the surviving profile must end up with. */
    expectedPhone?: string;
  } = {},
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

  if (sourceUserIds.length > 0) {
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
  }
  if (options.finalRole) highestRole = options.finalRole;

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
  const targetActiveRegistrations = new Map<
    string,
    { id: string; isWatching: boolean }
  >(
    (
      await d
        .select({
          id: activeRegistrationsTable.id,
          active_id: activeRegistrationsTable.active_id,
          is_watching: activeRegistrationsTable.is_watching,
        })
        .from(activeRegistrationsTable)
        .where(eq(activeRegistrationsTable.user_id, targetUserId))
    ).map((row) => [
      row.active_id,
      { id: row.id, isWatching: Boolean(row.is_watching) },
    ]),
  );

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
      is_watching: activeRegistrationsTable.is_watching,
    })
    .from(activeRegistrationsTable)
    .where(inArray(activeRegistrationsTable.user_id, sourceUserIds));

  let card = targetCard ? { ...targetCard } : null;
  let hasMahjong = Boolean(targetMahjong);
  let hasCredential = Boolean(targetCredential);
  const targetAccountKeys = new Set(
    targetAccounts.map((a) => `${a.provider}:${a.providerAccountId}`),
  );

  // Every write is collected first and executed in one D1 batch, so a failure
  // cannot leave a half-migrated account (the previous implementation awaited
  // each statement separately).
  type BatchStatement = Parameters<typeof d.batch>[0][number];
  const statements: BatchStatement[] = [];
  const push = (statement: BatchStatement) => statements.push(statement);

  // Transaction assertions: any failed prerequisite inserts 0 into a table
  // guarded by CHECK(ok=1), which aborts and rolls back the entire D1 batch.
  // This covers every write below, including TRPG permission moves that do
  // not carry their own sourceEnabled predicate.
  const ownershipIds = [targetUserId, ...sourceUserIds];
  const preConditions = [
    sql`EXISTS (SELECT 1 FROM "user" WHERE id = ${targetUserId} AND disabled = 0)`,
    sql`EXISTS (SELECT 1 FROM user_info WHERE id = ${targetUserId})`,
  ];
  if (sourceUserIds.length > 0) {
    preConditions.push(
      sql`(SELECT count(*) FROM "user" WHERE id IN (${sql.join(
        sourceUserIds.map((id) => sql`${id}`),
        sql`, `,
      )}) AND disabled = 0) = ${sourceUserIds.length}`,
    );
  }
  if (options.bindAccount) {
    preConditions.push(
      sql`NOT EXISTS (
        SELECT 1 FROM account
        WHERE provider = ${options.bindAccount.provider}
          AND providerAccountId = ${options.bindAccount.openid}
          AND userId NOT IN (${sql.join(
            ownershipIds.map((id) => sql`${id}`),
            sql`, `,
          )})
      )`,
    );
  }
  push(
    d.insert(accountMergeAssertions).values({
      ok: sql`CASE WHEN (${sql.join(
        preConditions,
        sql` AND `,
      )}) THEN 1 ELSE 0 END`,
    }),
  );

  // Resolve the strongest role from the database at execution time (not from
  // the pre-read snapshot), unless an external admin-phone override is given.
  if (options.finalRole) {
    push(
      d
        .update(users)
        .set({ role: options.finalRole as UserRole })
        .where(eq(users.id, targetUserId)),
    );
  } else {
    const roleIds = [targetUserId, ...sourceUserIds];
    push(
      d
        .update(users)
        .set({
          role: sql`(
            SELECT u.role FROM "user" u
            WHERE u.id IN (${sql.join(
              roleIds.map((id) => sql`${id}`),
              sql`, `,
            )}) AND u.disabled = 0
            ORDER BY CASE u.role
              WHEN 'admin' THEN 4 WHEN 'staff' THEN 3
              WHEN 'host' THEN 2 WHEN 'member' THEN 1 ELSE 0 END DESC
            LIMIT 1
          )`,
        })
        .where(eq(users.id, targetUserId)),
    );
  }

  if (options.bindAccount) {
    push(
      d
        .insert(accounts)
        .values({
          userId: targetUserId,
          type: "oauth",
          provider: options.bindAccount.provider,
          providerAccountId: options.bindAccount.openid,
        })
        .onConflictDoUpdate({
          target: [accounts.provider, accounts.providerAccountId],
          set: { userId: targetUserId },
          // Never steal an openid that belongs to an unrelated account.
          setWhere: sql`${accounts.userId} IN (${sql.join(
            [targetUserId, ...sourceUserIds].map((id) => sql`${id}`),
            sql`, `,
          )})`,
        }),
    );
  }

  if (options.claimPhone) {
    push(
      d
        .update(userInfoTable)
        .set({ phone: options.claimPhone })
        .where(
          and(
            eq(userInfoTable.id, targetUserId),
            sql`(${userInfoTable.phone} IS NULL OR ${userInfoTable.phone} = '')`,
          ),
        ),
    );
  }

  for (const sourceUserId of sourceUserIds) {
    console.log("[mergeUsersInto] merging", sourceUserId, "→", targetUserId);
    const sourceEnabled = sql`EXISTS (
      SELECT 1 FROM "user" su WHERE su.id = ${sourceUserId} AND su.disabled = 0
    )`;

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
                sourceEnabled,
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
        .where(and(eq(accounts.userId, sourceUserId), sourceEnabled)),
    );

    // b. Move table_occupancy
    push(
      d
        .update(tableOccupancyTable)
        .set({ user_id: targetUserId })
        .where(
          and(eq(tableOccupancyTable.user_id, sourceUserId), sourceEnabled),
        ),
    );

    // c. Move membership plans
    push(
      d
        .update(userMembershipPlansTable)
        .set({ user_id: targetUserId })
        .where(
          and(
            eq(userMembershipPlansTable.user_id, sourceUserId),
            sourceEnabled,
          ),
        ),
    );

    // d. Move mahjong registration; later sources are dropped when the target
    // already has one (user_id is unique).
    if (sourceMahjong.some((row) => row.user_id === sourceUserId)) {
      if (hasMahjong) {
        push(
          d
            .delete(mahjongRegistrationsTable)
            .where(
              and(
                eq(mahjongRegistrationsTable.user_id, sourceUserId),
                sourceEnabled,
              ),
            ),
        );
      } else {
        push(
          d
            .update(mahjongRegistrationsTable)
            .set({ user_id: targetUserId })
            .where(
              and(
                eq(mahjongRegistrationsTable.user_id, sourceUserId),
                sourceEnabled,
              ),
            ),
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
            .where(
              and(eq(userBusinessCardTable.id, sourceUserId), sourceEnabled),
            ),
        );
      } else {
        push(
          d
            .update(userBusinessCardTable)
            .set({ id: targetUserId })
            .where(
              and(eq(userBusinessCardTable.id, sourceUserId), sourceEnabled),
            ),
        );
        card = { ...sourceCard, id: targetUserId };
      }
    }

    // f. Move TRPG registrations, host sessions, access and tokens. These
    // statements rely on the batch-wide pre-assertion above (target/source
    // still enabled); D1 serializes the batch, so no writer can disable the
    // source between the assertion and this privilege move.
    for (const statement of trpgMergeStatements(
      d,
      sourceUserId,
      targetUserId,
    )) {
      push(statement as BatchStatement);
    }

    // g. Move player-organized actives and their registrations. When both
    // sides have a row for the same active, keep the player seat if either
    // registration is a real signup (not just watching).
    for (const registration of sourceActiveRegs.filter(
      (row) => row.user_id === sourceUserId,
    )) {
      const existing = targetActiveRegistrations.get(registration.active_id);
      if (existing) {
        if (existing.isWatching && !registration.is_watching) {
          push(
            d
              .update(activeRegistrationsTable)
              .set({ is_watching: false })
              .where(eq(activeRegistrationsTable.id, existing.id)),
          );
          existing.isWatching = false;
        }
        push(
          d
            .delete(activeRegistrationsTable)
            .where(
              and(
                eq(activeRegistrationsTable.id, registration.id),
                sourceEnabled,
              ),
            ),
        );
      } else {
        push(
          d
            .update(activeRegistrationsTable)
            .set({ user_id: targetUserId })
            .where(
              and(
                eq(activeRegistrationsTable.id, registration.id),
                sourceEnabled,
              ),
            ),
        );
        targetActiveRegistrations.set(registration.active_id, {
          id: registration.id,
          isWatching: Boolean(registration.is_watching),
        });
      }
    }
    push(
      d
        .update(activesTable)
        .set({ creator_id: targetUserId })
        .where(and(eq(activesTable.creator_id, sourceUserId), sourceEnabled)),
    );

    // h. Keep in-app notifications.
    push(
      d
        .update(userNotificationsTable)
        .set({ user_id: targetUserId })
        .where(
          and(eq(userNotificationsTable.user_id, sourceUserId), sourceEnabled),
        ),
    );

    // i. Password credentials: keep the target's if both exist.
    if (sourceCredentials.some((row) => row.user_id === sourceUserId)) {
      if (hasCredential) {
        push(
          d
            .delete(userCredentialsTable)
            .where(
              and(
                eq(userCredentialsTable.user_id, sourceUserId),
                sourceEnabled,
              ),
            ),
        );
      } else {
        push(
          d
            .update(userCredentialsTable)
            .set({ user_id: targetUserId })
            .where(
              and(
                eq(userCredentialsTable.user_id, sourceUserId),
                sourceEnabled,
              ),
            ),
        );
        hasCredential = true;
      }
    }

    // j. Fill missing profile fields with SQL-time emptiness checks. This
    // never overwrites a value that another request changed after the plan was
    // read, and points are added rather than replaced.
    push(
      d
        .update(userInfoTable)
        .set({
          nickname: sql`coalesce(
            nullif(${userInfoTable.nickname}, ''),
            (SELECT nullif(src.nickname, '') FROM user_info src WHERE src.id = ${sourceUserId}),
            ${userInfoTable.nickname}
          )`,
          avatar_url: sql`coalesce(
            ${userInfoTable.avatar_url},
            (SELECT src.avatar_url FROM user_info src WHERE src.id = ${sourceUserId})
          )`,
          preferred_store_id: sql`coalesce(
            ${userInfoTable.preferred_store_id},
            (SELECT src.preferred_store_id FROM user_info src WHERE src.id = ${sourceUserId})
          )`,
          preferred_locale: sql`coalesce(
            ${userInfoTable.preferred_locale},
            (SELECT src.preferred_locale FROM user_info src WHERE src.id = ${sourceUserId})
          )`,
          points: sql`coalesce(${userInfoTable.points}, 0) + coalesce((
            SELECT coalesce(src.points, 0)
            FROM user_info src
            WHERE src.id = ${sourceUserId}
              AND EXISTS (
                SELECT 1 FROM "user" su
                WHERE su.id = ${sourceUserId} AND su.disabled = 0
              )
          ), 0)`,
        })
        .where(and(eq(userInfoTable.id, targetUserId), sourceEnabled)),
    );

    // k. Badges and preferences have their own id PKs, so moving user_id is
    // safe and can be part of the same atomic transaction.
    push(
      d
        .update(userBadgesTable)
        .set({ user_id: targetUserId })
        .where(and(eq(userBadgesTable.user_id, sourceUserId), sourceEnabled)),
    );
    push(
      d
        .update(userPreferencesTable)
        .set({ user_id: targetUserId })
        .where(
          and(eq(userPreferencesTable.user_id, sourceUserId), sourceEnabled),
        ),
    );

    // l. Remove the source profile first, then disable the source account.
    // The old JWT is rejected by currentAccount() and the middleware will not
    // recreate the profile.
    push(
      d
        .delete(userInfoTable)
        .where(and(eq(userInfoTable.id, sourceUserId), sourceEnabled)),
    );
    push(
      d
        .update(users)
        .set({ name: "[merged]", role: "customer", disabled: true })
        .where(and(eq(users.id, sourceUserId), sourceEnabled)),
    );

    mergedUserIds.push(sourceUserId);
  }

  // Postcondition: the surviving identity must be enabled, own the verified
  // phone and own the bound openid. A zero-row conditional UPDATE/UPSERT now
  // fails the batch instead of silently issuing a session for the wrong user.
  const postConditions = [
    sql`EXISTS (SELECT 1 FROM "user" WHERE id = ${targetUserId} AND disabled = 0)`,
  ];
  if (options.expectedPhone) {
    postConditions.push(
      sql`(SELECT phone FROM user_info WHERE id = ${targetUserId}) = ${options.expectedPhone}`,
    );
  }
  if (options.bindAccount) {
    postConditions.push(
      sql`EXISTS (
        SELECT 1 FROM account
        WHERE provider = ${options.bindAccount.provider}
          AND providerAccountId = ${options.bindAccount.openid}
          AND userId = ${targetUserId}
      )`,
    );
  }
  push(
    d.insert(accountMergeAssertions).values({
      ok: sql`CASE WHEN (${sql.join(
        postConditions,
        sql` AND `,
      )}) THEN 1 ELSE 0 END`,
    }),
  );
  push(d.delete(accountMergeAssertions));

  await d.batch(statements as unknown as Parameters<typeof d.batch>[0]);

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

  return {
    merged: mergedUserIds.length > 0,
    mergedUserIds,
    role: highestRole,
  };
}

/**
 * Highest role among the target and the given sources, read from the database.
 */
async function highestRoleFor(
  DB: D1Database,
  targetUserId: string,
  sourceUserIds: string[],
): Promise<string> {
  const d = db(DB);
  const ids = [targetUserId, ...sourceUserIds];
  const rows = await d
    .select({ role: users.role })
    .from(users)
    .where(and(inArray(users.id, ids), eq(users.disabled, false)));
  let role = "customer";
  for (const row of rows) {
    if (rolePriority(row.role) > rolePriority(role)) role = row.role;
  }
  return role;
}

/**
 * Merge all accounts sharing the given phone number into `targetUserId`.
 * Call AFTER the phone has been verified (SMS code confirmed).
 *
 * `extraSourceUserIds` lets the miniapp add the already-bound WeChat account
 * to the same plan; `bindAccount`/`claimPhone` are applied in the same batch.
 */
export async function mergeByPhone(
  DB: D1Database,
  KV: KVNamespace,
  targetUserId: string,
  phone: string,
  options: {
    extraSourceUserIds?: string[];
    bindAccount?: { provider: string; openid: string };
    claimPhone?: string;
  } = {},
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

  const candidateIds = [
    ...new Set([
      ...sourceInfos.map((s) => s.id),
      ...sourceAccounts.map((s) => s.userId),
      ...(options.extraSourceUserIds ?? []),
    ]),
  ].filter((id) => id !== targetUserId);

  const enabledSources =
    candidateIds.length > 0
      ? await d
          .select({ id: users.id })
          .from(users)
          .where(
            and(inArray(users.id, candidateIds), eq(users.disabled, false)),
          )
      : [];
  const sourceUserIds = enabledSources.map((user) => user.id);

  const highestRole = await highestRoleFor(DB, targetUserId, sourceUserIds);
  const finalRole = await resolveAdminRole(KV, phone, highestRole);
  // Only an external admin-phone promotion needs an absolute override; all
  // other roles are resolved from the live database inside the batch.
  const roleOverride =
    finalRole === "admin" && highestRole !== "admin" ? "admin" : undefined;

  const { mergedUserIds } = await mergeUsersInto(
    DB,
    targetUserId,
    sourceUserIds,
    {
      finalRole: roleOverride,
      bindAccount: options.bindAccount,
      claimPhone: options.claimPhone,
      expectedPhone: phone,
    },
  );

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

  // Resolve the final role before the merge so the role update is part of the
  // same atomic batch.
  const targetInfo = await d.query.userInfoTable.findFirst({
    where: (ui, { eq }) => eq(ui.id, targetUserId),
    columns: { phone: true },
  });
  const highestRole = await highestRoleFor(
    DB,
    targetUserId,
    enabledSourceUserIds,
  );
  const finalRole = targetInfo?.phone
    ? await resolveAdminRole(KV, targetInfo.phone, highestRole)
    : highestRole;
  const roleOverride =
    finalRole === "admin" && highestRole !== "admin" ? "admin" : undefined;

  const { mergedUserIds } = await mergeUsersInto(
    DB,
    targetUserId,
    enabledSourceUserIds,
    { finalRole: roleOverride },
  );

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
