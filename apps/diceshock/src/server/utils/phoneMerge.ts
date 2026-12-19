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

import type { AdapterAccountType } from "@auth/core/adapters";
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
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import { adminGrantStatements } from "../services/privilege";
import { rolePriority } from "./rolePriority";

export const ADMIN_PHONES_KV_KEY = "admin_phones";

/** Identity/ownership conflict that must fail the login, not be swallowed. */
export class IdentityConflictError extends Error {}

/**
 * A failed transaction assertion inserts ok=0, which violates this CHECK and
 * aborts the entire D1 batch (rolling back every earlier write).
 */
const accountMergeAssertions = sqliteTable("account_merge_assertions", {
  ok: integer("ok").notNull(),
});

const wechatUnionidClaims = sqliteTable("wechat_unionid_claims", {
  unionid: text("unionid").primaryKey(),
  userId: text("user_id").notNull(),
  updatedAt: integer("updated_at").notNull(),
  writeToken: text("write_token"),
});

export interface MergeResult {
  merged: boolean;
  /** IDs of accounts that were merged (disabled) */
  mergedUserIds: string[];
  /** Final role after merge */
  role: string;
  /** True only when this transaction actually changed a non-admin to admin. */
  promoted?: boolean;
  /** Exact auth_version returned by this transaction's promotion UPDATE. */
  promotedVersion?: number;
  /** Durable token returned by this transaction's first-claim INSERT. */
  newClaim?: { writeToken: string; unionid: string; userId: string };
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
    /** Relationship that made each source eligible for this merge. */
    sourceEligibility?: Record<
      string,
      "phone" | "sms" | "unbound" | "wechat" | "unionid"
    >;
    /** Create the surviving user/profile and bind the openid in this batch. */
    createTarget?: { name: string; uid: string; now: Date };
    /** Web SMS verification: overwrite the target's previous phone atomically. */
    rebindPhone?: boolean;
    /** Web SMS verification: leave exactly one SMS credential for the phone. */
    manageSmsAccount?: boolean;
    /**
     * Separate from role granting: only an explicit admin action may merge
     * accounts that already hold admin/staff roles.
     */
    privilegedMergeAuthorized?: boolean;
    /** Durable UnionID claim written atomically with a UnionID merge. */
    unionidClaim?: string;
    /** Existing SMS login must not recreate a credential revoked after pre-read. */
    requireExistingSmsAccount?: boolean;
    /** Admin profile edit committed in the same batch as the phone merge. */
    profileUpdate?: { name?: string; nickname?: string };
    /** Additional business write that must commit/rollback with the merge. */
    extraStatements?: unknown[];
    /** First cross-channel OAuth login: create the minimal target profile. */
    createMinimalTargetProfile?: boolean;
    /** Trusted authentication start version; merge may only advance v -> v+1. */
    expectedAuthVersion?: number;
    /** OAuth binding that must still exist at execution time. */
    oauthBinding?: {
      provider: string;
      providerAccountId: string;
      userId: string;
    };
    /** Caller-supplied authority/target preconditions for admin edits. */
    extraPreConditions?: SQL[];
  } = {},
): Promise<{
  mergedUserIds: string[];
  highestRole: string;
  promoted: boolean;
  promotedVersion: number | undefined;
}> {
  // Retention policy: chat transcripts, preference push logs and admin search
  // history are audit/history records. They are intentionally not migrated and
  // remain attached to the disabled source id; only live assets and identity
  // bindings move to the surviving account.
  const d = db(DB);
  const mergedUserIds: string[] = [];

  const targetUser = await d.query.users.findFirst({
    where: (u, { eq }) => eq(u.id, targetUserId),
    columns: { role: true, disabled: true, name: true },
  });
  const creatingTarget = !targetUser && Boolean(options.createTarget);
  if (targetUser?.disabled || (!targetUser && !creatingTarget))
    throw new Error("目标账号已停用，不能参与账号合并");
  const targetInfo = await d.query.userInfoTable.findFirst({
    where: (ui, { eq }) => eq(ui.id, targetUserId),
    columns: { id: true, phone: true },
  });
  let highestRole: string = targetUser?.role ?? "customer";
  const sourceRoles: string[] = [];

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
      sourceRoles.push(source.role);
      if (rolePriority(source.role) > rolePriority(highestRole))
        highestRole = source.role;
    }
  }
  if (options.finalRole) highestRole = options.finalRole;

  // Automatic phone/WeChat merge must not involve admin/staff identities at
  // all: neither raising a customer nor absorbing credentials into a
  // privileged target. The admin-phone list grants the role; it is NOT an
  // authorization to merge already privileged accounts. That needs the
  // separate privilegedMergeAuthorized flag (only set by an admin action).
  if (!options.privilegedMergeAuthorized && sourceUserIds.length > 0) {
    const targetRole = targetUser?.role ?? "customer";
    const targetPrivileged = targetRole === "admin" || targetRole === "staff";
    const sourcePrivileged = sourceRoles.some(
      (role) => role === "admin" || role === "staff",
    );
    // An admin-phone role grant is not a merge authorization: if there is
    // anything to merge, require the separate privileged merge authorization.
    if (targetPrivileged || sourcePrivileged || options.finalRole === "admin")
      throw new Error("高权限账号合并需管理员确认");
  }

  const targetAccounts = await d
    .select({
      userId: accounts.userId,
      provider: accounts.provider,
      providerAccountId: accounts.providerAccountId,
    })
    .from(accounts)
    .where(eq(accounts.userId, targetUserId));

  const sourceAccounts = await d
    .select({
      userId: accounts.userId,
      provider: accounts.provider,
      providerAccountId: accounts.providerAccountId,
    })
    .from(accounts)
    .where(inArray(accounts.userId, sourceUserIds));

  const targetAccountKeys = new Set(
    targetAccounts.map((a) => `${a.provider}:${a.providerAccountId}`),
  );

  // UnionID merges must also reconcile the phone/SMS pair. A target without a
  // phone may inherit exactly one source phone; different non-empty phones or
  // an SMS credential for another number are conflicts, never silent merges.
  const sourceProfileRows =
    sourceUserIds.length > 0
      ? await d
          .select({ id: userInfoTable.id, phone: userInfoTable.phone })
          .from(userInfoTable)
          .where(inArray(userInfoTable.id, sourceUserIds))
      : [];
  const sourcePhones = [
    ...new Set(
      sourceProfileRows.map((row) => row.phone?.trim() || "").filter(Boolean),
    ),
  ];
  const targetPhone = targetInfo?.phone?.trim() || null;
  let desiredPhone: string | null = options.expectedPhone ?? targetPhone;
  if (!options.expectedPhone) {
    if (targetPhone) {
      if (sourcePhones.some((value) => value !== targetPhone))
        throw new Error("手机号冲突，不能静默合并账号");
    } else if (sourcePhones.length === 1) {
      desiredPhone = sourcePhones[0];
    } else if (sourcePhones.length > 1) {
      throw new Error("手机号冲突，不能静默合并账号");
    }
    const smsAccounts = [...targetAccounts, ...sourceAccounts].filter(
      (account) => account.provider === "SMS",
    );
    if (
      smsAccounts.length > 0 &&
      (!desiredPhone ||
        smsAccounts.some(
          (account) => account.providerAccountId !== desiredPhone,
        ))
    )
      throw new Error("SMS 凭据与手机号冲突，不能静默合并账号");
  }

  // Every write is collected first and executed in one D1 batch, so a failure
  // cannot leave a half-migrated account (the previous implementation awaited
  // each statement separately).
  type BatchStatement = Parameters<typeof d.batch>[0][number];
  const statements: BatchStatement[] = [];
  const push = (statement: BatchStatement) => statements.push(statement);

  // New miniapp accounts and the legacy SMS-login profile are created inside
  // this same transaction. A failed merge therefore leaves no half-created
  // user/account behind that a later normal login could use to bypass it.
  if (creatingTarget && options.createTarget) {
    push(
      d
        .insert(users)
        .values({
          id: targetUserId,
          name: options.createTarget.name,
          role: "customer",
          disabled: false,
        })
        .onConflictDoNothing(),
    );
    push(
      d
        .insert(userInfoTable)
        .values({
          id: targetUserId,
          uid: options.createTarget.uid,
          nickname: options.createTarget.name,
          phone: options.expectedPhone ?? null,
          points: 0,
          create_at: options.createTarget.now,
        })
        .onConflictDoNothing(),
    );
  } else if (targetUser && !targetInfo && options.expectedPhone) {
    push(
      d
        .insert(userInfoTable)
        .values({
          id: targetUserId,
          uid: nanoid(),
          nickname: targetUser.name?.trim() || "用户",
          phone: options.expectedPhone,
          points: 0,
          create_at: new Date(),
        })
        .onConflictDoNothing(),
    );
  } else if (targetUser && !targetInfo && options.createMinimalTargetProfile) {
    push(
      d
        .insert(userInfoTable)
        .values({
          id: targetUserId,
          uid: nanoid(),
          nickname: targetUser.name?.trim() || "用户",
          phone: null,
          points: 0,
          create_at: new Date(),
        })
        .onConflictDoNothing(),
    );
  }

  // Transaction assertions: any failed prerequisite inserts 0 into a table
  // guarded by CHECK(ok=1), which aborts and rolls back the entire D1 batch.
  // This covers every write below, including TRPG permission moves that do
  // not carry their own sourceEnabled predicate.
  const ownershipIds = [targetUserId, ...sourceUserIds];
  const preConditions = [
    sql`EXISTS (SELECT 1 FROM "user" WHERE id = ${targetUserId} AND disabled = 0)`,
    sql`EXISTS (SELECT 1 FROM user_info WHERE id = ${targetUserId})`,
  ];
  if (options.expectedAuthVersion !== undefined) {
    preConditions.push(
      sql`(SELECT auth_version FROM "user" WHERE id = ${targetUserId}) = ${options.expectedAuthVersion}`,
    );
  }
  if (options.oauthBinding) {
    preConditions.push(
      sql`EXISTS (
        SELECT 1 FROM account
        WHERE provider = ${options.oauthBinding.provider}
          AND providerAccountId = ${options.oauthBinding.providerAccountId}
          AND userId = ${options.oauthBinding.userId}
      )`,
    );
  }
  if (options.extraPreConditions)
    preConditions.push(...options.extraPreConditions);
  if (sourceUserIds.length > 0) {
    preConditions.push(
      sql`(SELECT count(*) FROM "user" WHERE id IN (${sql.join(
        sourceUserIds.map((id) => sql`${id}`),
        sql`, `,
      )}) AND disabled = 0) = ${sourceUserIds.length}`,
    );
    if (!options.privilegedMergeAuthorized) {
      preConditions.push(
        sql`NOT EXISTS (
          SELECT 1 FROM "user" u
          WHERE u.id IN (${sql.join(
            ownershipIds.map((id) => sql`${id}`),
            sql`, `,
          )})
            AND u.disabled = 0
            AND u.role IN ('admin', 'staff')
        )`,
      );
    }
  }
  if (options.expectedPhone) {
    preConditions.push(
      sql`NOT EXISTS (
        SELECT 1 FROM user_info
        WHERE phone = ${options.expectedPhone}
          AND id NOT IN (${sql.join(
            ownershipIds.map((id) => sql`${id}`),
            sql`, `,
          )})
      )`,
    );
  }
  if (!options.expectedPhone) {
    if (targetPhone) {
      preConditions.push(
        sql`(SELECT phone FROM user_info WHERE id = ${targetUserId}) = ${targetPhone}`,
      );
    } else {
      preConditions.push(
        sql`((SELECT phone FROM user_info WHERE id = ${targetUserId}) IS NULL
          OR (SELECT phone FROM user_info WHERE id = ${targetUserId}) = '')`,
      );
    }
    const sourceProfileMap = new Map(
      sourceProfileRows.map((row) => [row.id, row]),
    );
    for (const sourceId of sourceUserIds) {
      const row = sourceProfileMap.get(sourceId);
      if (!row) {
        preConditions.push(
          sql`NOT EXISTS (SELECT 1 FROM user_info WHERE id = ${sourceId})`,
        );
      } else if (row.phone?.trim()) {
        preConditions.push(
          sql`EXISTS (SELECT 1 FROM user_info WHERE id = ${sourceId})
            AND (SELECT phone FROM user_info WHERE id = ${row.id}) = ${row.phone.trim()}`,
        );
      } else {
        preConditions.push(
          sql`EXISTS (SELECT 1 FROM user_info WHERE id = ${sourceId})
            AND ((SELECT phone FROM user_info WHERE id = ${row.id}) IS NULL
              OR (SELECT phone FROM user_info WHERE id = ${row.id}) = '')`,
        );
      }
    }
    const plannedSms = [...targetAccounts, ...sourceAccounts].filter(
      (account) => account.provider === "SMS",
    );
    preConditions.push(
      sql`(SELECT count(*) FROM account WHERE provider = 'SMS'
          AND userId IN (${sql.join(
            ownershipIds.map((id) => sql`${id}`),
            sql`, `,
          )})) = ${plannedSms.length}`,
    );
    for (const account of plannedSms) {
      preConditions.push(
        sql`EXISTS (
          SELECT 1 FROM account
          WHERE userId = ${account.userId} AND provider = 'SMS'
            AND providerAccountId = ${account.providerAccountId}
        )`,
      );
    }
    if (desiredPhone) {
      preConditions.push(
        sql`NOT EXISTS (
          SELECT 1 FROM account
          WHERE provider = 'SMS' AND providerAccountId <> ${desiredPhone}
            AND userId IN (${sql.join(
              ownershipIds.map((id) => sql`${id}`),
              sql`, `,
            )})
        )`,
      );
    } else {
      preConditions.push(
        sql`NOT EXISTS (
          SELECT 1 FROM account
          WHERE provider = 'SMS'
            AND userId IN (${sql.join(
              ownershipIds.map((id) => sql`${id}`),
              sql`, `,
            )})
        )`,
      );
    }
  }
  if (!options.expectedPhone && desiredPhone) {
    preConditions.push(
      sql`NOT EXISTS (
        SELECT 1 FROM user_info WHERE phone = ${desiredPhone}
          AND id NOT IN (${sql.join(
            ownershipIds.map((id) => sql`${id}`),
            sql`, `,
          )})
      )`,
      sql`NOT EXISTS (
        SELECT 1 FROM account
        WHERE provider = 'SMS' AND providerAccountId = ${desiredPhone}
          AND userId NOT IN (${sql.join(
            ownershipIds.map((id) => sql`${id}`),
            sql`, `,
          )})
      )`,
    );
    // The target phone is migrated after the pre-condition assertion below,
    // so the assertion still observes the planned empty target state.
  }
  if (
    options.manageSmsAccount &&
    options.requireExistingSmsAccount &&
    options.expectedPhone
  ) {
    preConditions.push(
      sql`EXISTS (
        SELECT 1 FROM account
        WHERE userId = ${targetUserId} AND provider = 'SMS'
          AND providerAccountId = ${options.expectedPhone}
      )`,
    );
  }
  if (creatingTarget && options.expectedPhone) {
    preConditions.push(
      sql`NOT EXISTS (
        SELECT 1 FROM user_info
        WHERE phone = ${options.expectedPhone} AND id <> ${targetUserId}
      )`,
    );
  }
  if (
    !options.expectedPhone &&
    Object.values(options.sourceEligibility ?? {}).some(
      (basis) => basis !== "wechat" && basis !== "unionid",
    )
  )
    throw new Error("缺少已验证手机号，无法校验合并资格");
  for (const [sourceId, basis] of Object.entries(
    options.sourceEligibility ?? {},
  )) {
    if (basis === "phone") {
      preConditions.push(
        sql`EXISTS (
          SELECT 1 FROM user_info
          WHERE id = ${sourceId} AND phone = ${options.expectedPhone}
        )`,
      );
    } else if (basis === "sms") {
      preConditions.push(
        sql`EXISTS (
          SELECT 1 FROM account
          WHERE userId = ${sourceId} AND provider = 'SMS'
            AND providerAccountId = ${options.expectedPhone}
        ) AND EXISTS (
          SELECT 1 FROM user_info
          WHERE id = ${sourceId}
            AND (phone IS NULL OR phone = '' OR phone = ${options.expectedPhone})
        )`,
      );
    } else if (basis === "unbound") {
      preConditions.push(
        sql`EXISTS (
          SELECT 1 FROM user_info
          WHERE id = ${sourceId}
            AND (phone IS NULL OR phone = '' OR phone = ${options.expectedPhone})
        )`,
      );
    } else if (basis === "wechat" || basis === "unionid") {
      if (!options.unionidClaim)
        throw new Error("缺少 UnionID 归属，无法校验合并资格");
      preConditions.push(
        sql`EXISTS (
          SELECT 1 FROM wechat_unionid_claims
          WHERE unionid = ${options.unionidClaim} AND user_id = ${sourceId}
        )`,
      );
    }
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
  if (!options.expectedPhone && desiredPhone && !targetPhone) {
    push(
      d
        .update(userInfoTable)
        .set({ phone: desiredPhone })
        .where(
          and(
            eq(userInfoTable.id, targetUserId),
            sql`(${userInfoTable.phone} IS NULL OR ${userInfoTable.phone} = '')`,
          ),
        ),
    );
  }

  // Resolve the strongest role from the database at execution time (not from
  // the pre-read snapshot), unless an external admin-phone override is given.
  let adminGrantUpdateIndex = -1;
  if (options.finalRole === "admin") {
    // Decide at execution time: adminGrantStatements only revokes/increments
    // when the current role is not admin, and RETURNING exposes the exact new
    // auth_version created by this transaction (never a pre-read guess).
    const grantStatements = adminGrantStatements(d, targetUserId);
    adminGrantUpdateIndex = statements.length + grantStatements.length - 1;
    for (const statement of grantStatements) push(statement as BatchStatement);
  } else if (options.finalRole) {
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

  // Claim the verified phone when the target profile was created without it
  // (the legacy SMS JWT callback can run before userInjMiddleware fills it).
  const claimPhone =
    options.claimPhone ??
    (!targetInfo?.phone && options.expectedPhone
      ? options.expectedPhone
      : undefined);
  if (claimPhone) {
    push(
      d
        .update(userInfoTable)
        .set({ phone: claimPhone })
        .where(
          and(
            eq(userInfoTable.id, targetUserId),
            sql`(${userInfoTable.phone} IS NULL OR ${userInfoTable.phone} = '')`,
          ),
        ),
    );
  }

  if (options.rebindPhone) {
    if (!options.expectedPhone) throw new Error("缺少已验证手机号，无法换绑");
    push(
      d
        .update(userInfoTable)
        .set({ phone: options.expectedPhone })
        .where(eq(userInfoTable.id, targetUserId)),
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

    // d. Move mahjong registration with execution-time existence checks
    // (user_id is unique): delete if the target has one, otherwise move.
    push(
      d.delete(mahjongRegistrationsTable).where(
        and(
          eq(mahjongRegistrationsTable.user_id, sourceUserId),
          sourceEnabled,
          sql`EXISTS (
              SELECT 1 FROM mahjong_registrations t WHERE t.user_id = ${targetUserId}
            )`,
        ),
      ),
    );
    push(
      d
        .update(mahjongRegistrationsTable)
        .set({ user_id: targetUserId })
        .where(
          and(
            eq(mahjongRegistrationsTable.user_id, sourceUserId),
            sourceEnabled,
            sql`NOT EXISTS (
              SELECT 1 FROM mahjong_registrations t WHERE t.user_id = ${targetUserId}
            )`,
          ),
        ),
    );

    // e. Merge business card with execution-time existence/emptiness checks:
    // move when the target has none, otherwise fill only empty target fields.
    push(
      d
        .update(userBusinessCardTable)
        .set({ id: targetUserId })
        .where(
          and(
            eq(userBusinessCardTable.id, sourceUserId),
            sourceEnabled,
            sql`NOT EXISTS (
              SELECT 1 FROM user_business_card t WHERE t.id = ${targetUserId}
            )`,
          ),
        ),
    );
    push(
      d
        .update(userBusinessCardTable)
        .set({
          wechat: sql`coalesce(
            nullif(${userBusinessCardTable.wechat}, ''),
            (SELECT src.wechat FROM user_business_card src WHERE src.id = ${sourceUserId})
          )`,
          qq: sql`coalesce(
            nullif(${userBusinessCardTable.qq}, ''),
            (SELECT src.qq FROM user_business_card src WHERE src.id = ${sourceUserId})
          )`,
          custom_content: sql`coalesce(
            nullif(${userBusinessCardTable.custom_content}, ''),
            (SELECT src.custom_content FROM user_business_card src WHERE src.id = ${sourceUserId})
          )`,
        })
        .where(
          and(
            eq(userBusinessCardTable.id, targetUserId),
            sql`EXISTS (
              SELECT 1 FROM user_business_card src WHERE src.id = ${sourceUserId}
            )`,
          ),
        ),
    );
    push(
      d
        .delete(userBusinessCardTable)
        .where(and(eq(userBusinessCardTable.id, sourceUserId), sourceEnabled)),
    );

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

    // g. Move player-organized actives and registrations with set-based SQL:
    // promote a watching target when the source has a real signup, drop only
    // rows that collide with the current target set, then move the rest. This
    // reads the live rows at execution time instead of a plan-time snapshot.
    push(
      d
        .update(activeRegistrationsTable)
        .set({ is_watching: false })
        .where(
          and(
            eq(activeRegistrationsTable.user_id, targetUserId),
            eq(activeRegistrationsTable.is_watching, true),
            sourceEnabled,
            sql`${activeRegistrationsTable.active_id} IN (
              SELECT active_id FROM active_registrations
              WHERE user_id = ${sourceUserId} AND is_watching = 0
            )`,
          ),
        ),
    );
    push(
      d.delete(activeRegistrationsTable).where(
        and(
          eq(activeRegistrationsTable.user_id, sourceUserId),
          sourceEnabled,
          sql`${activeRegistrationsTable.active_id} IN (
              SELECT active_id FROM active_registrations
              WHERE user_id = ${targetUserId}
            )`,
        ),
      ),
    );
    push(
      d
        .update(activeRegistrationsTable)
        .set({ user_id: targetUserId })
        .where(
          and(
            eq(activeRegistrationsTable.user_id, sourceUserId),
            sourceEnabled,
          ),
        ),
    );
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

    // i. Password credentials are never carried across identities: a source
    // password must not become a way into the surviving account. The target
    // keeps its own credential; source credentials are removed so a password
    // reset is required if the surviving account had none.
    push(
      d
        .delete(userCredentialsTable)
        .where(
          and(eq(userCredentialsTable.user_id, sourceUserId), sourceEnabled),
        ),
    );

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

    // k. Move UnionID claims owned by the source so no valid claim can keep
    // pointing at a merged/disabled account.
    push(
      d
        .update(wechatUnionidClaims)
        .set({ userId: targetUserId, updatedAt: Date.now() })
        .where(
          and(eq(wechatUnionidClaims.userId, sourceUserId), sourceEnabled),
        ),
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

  // Every phone merge, not only Web rebind, must leave no SMS credential for
  // a different phone on the surviving account.
  if (options.expectedPhone) {
    push(
      d
        .delete(accounts)
        .where(
          and(
            eq(accounts.userId, targetUserId),
            eq(accounts.provider, "SMS"),
            sql`${accounts.providerAccountId} <> ${options.expectedPhone}`,
          ),
        ),
    );
  }

  if (options.manageSmsAccount) {
    if (!options.expectedPhone)
      throw new Error("缺少已验证手机号，无法管理 SMS 凭据");
    push(
      d
        .delete(accounts)
        .where(
          and(
            eq(accounts.userId, targetUserId),
            eq(accounts.provider, "SMS"),
            sql`${accounts.providerAccountId} <> ${options.expectedPhone}`,
          ),
        ),
    );
    push(
      d
        .insert(accounts)
        .values({
          userId: targetUserId,
          type: "credentials" as AdapterAccountType,
          provider: "SMS",
          providerAccountId: options.expectedPhone,
        })
        .onConflictDoNothing(),
    );
  }

  if (options.unionidClaim) {
    const now = Date.now();
    push(
      d
        .insert(wechatUnionidClaims)
        .values({
          unionid: options.unionidClaim,
          userId: targetUserId,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: wechatUnionidClaims.unionid,
          set: { userId: targetUserId, updatedAt: now },
        }),
    );
  }

  if (options.profileUpdate?.name) {
    push(
      d
        .update(users)
        .set({ name: options.profileUpdate.name })
        .where(eq(users.id, targetUserId)),
    );
  }
  if (options.profileUpdate?.nickname) {
    push(
      d
        .update(userInfoTable)
        .set({ nickname: options.profileUpdate.nickname })
        .where(eq(userInfoTable.id, targetUserId)),
    );
  }

  for (const statement of options.extraStatements ?? [])
    push(statement as BatchStatement);

  // Postcondition: the surviving identity must be enabled, own the verified
  // phone and own the bound openid. A zero-row conditional UPDATE/UPSERT now
  // fails the batch instead of silently issuing a session for the wrong user.
  const postConditions = [
    sql`EXISTS (SELECT 1 FROM "user" WHERE id = ${targetUserId} AND disabled = 0)`,
  ];
  if (sourceUserIds.length > 0) {
    postConditions.push(
      sql`NOT EXISTS (
        SELECT 1 FROM wechat_unionid_claims
        WHERE user_id IN (${sql.join(
          sourceUserIds.map((id) => sql`${id}`),
          sql`, `,
        )})
      )`,
    );
  }
  if (options.expectedPhone) {
    postConditions.push(
      sql`(SELECT phone FROM user_info WHERE id = ${targetUserId}) = ${options.expectedPhone}`,
      sql`(SELECT count(*) FROM user_info WHERE phone = ${options.expectedPhone}) = 1`,
      sql`NOT EXISTS (
        SELECT 1 FROM account
        WHERE userId = ${targetUserId} AND provider = 'SMS'
          AND providerAccountId <> ${options.expectedPhone}
      )`,
    );
  } else if (desiredPhone) {
    postConditions.push(
      sql`(SELECT phone FROM user_info WHERE id = ${targetUserId}) = ${desiredPhone}`,
      sql`(SELECT count(*) FROM user_info WHERE phone = ${desiredPhone}) = 1`,
      sql`NOT EXISTS (
        SELECT 1 FROM account
        WHERE userId = ${targetUserId} AND provider = 'SMS'
          AND providerAccountId <> ${desiredPhone}
      )`,
    );
  } else {
    postConditions.push(
      sql`NOT EXISTS (
        SELECT 1 FROM account
        WHERE userId = ${targetUserId} AND provider = 'SMS'
      )`,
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
  if (options.manageSmsAccount) {
    postConditions.push(
      sql`EXISTS (
        SELECT 1 FROM account
        WHERE provider = 'SMS' AND providerAccountId = ${options.expectedPhone}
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

  const batchResults = await d.batch(
    statements as unknown as Parameters<typeof d.batch>[0],
  );
  let promotedVersion: number | undefined;
  if (adminGrantUpdateIndex >= 0) {
    const raw = batchResults[adminGrantUpdateIndex] as unknown;
    const rows = Array.isArray(raw)
      ? raw
      : ((raw as { results?: unknown[] } | null)?.results ?? []);
    const first = rows[0] as
      | { auth_version?: unknown; authVersion?: unknown }
      | undefined;
    const value = first?.auth_version ?? first?.authVersion;
    if (typeof value === "number") promotedVersion = value;
  }

  return {
    mergedUserIds,
    highestRole,
    promoted: promotedVersion !== undefined,
    promotedVersion,
  };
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
    /** Sources that were eligible as WeChat guests with no bound phone yet. */
    unboundSourceUserIds?: string[];
    bindAccount?: { provider: string; openid: string };
    claimPhone?: string;
    createTarget?: { name: string; uid: string; now: Date };
    rebindPhone?: boolean;
    manageSmsAccount?: boolean;
    requireExistingSmsAccount?: boolean;
    profileUpdate?: { name?: string; nickname?: string };
    suppressAdminPromotion?: boolean;
    /** Admin/mahjong phone writes must reject a competing owner, not merge. */
    rejectConflicts?: boolean;
    expectedAuthVersion?: number;
    oauthBinding?: {
      provider: string;
      providerAccountId: string;
      userId: string;
    };
    extraStatements?: unknown[];
    extraPreConditions?: SQL[];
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

  // Also find via account table (SMS provider). A stale SMS credential whose
  // owner now has a different bound phone must never pull that account in.
  const sourceAccounts = await d
    .select({ userId: accounts.userId })
    .from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .innerJoin(userInfoTable, eq(userInfoTable.id, accounts.userId))
    .where(
      and(
        eq(accounts.provider, "SMS"),
        eq(accounts.providerAccountId, phone),
        sql`${accounts.userId} <> ${targetUserId}`,
        eq(users.disabled, false),
        sql`(${userInfoTable.phone} IS NULL OR ${userInfoTable.phone} = '' OR ${userInfoTable.phone} = ${phone})`,
      ),
    );

  const unboundSourceIds = new Set(options.unboundSourceUserIds ?? []);
  const candidateIds = [
    ...new Set([
      ...sourceInfos.map((s) => s.id),
      ...sourceAccounts.map((s) => s.userId),
      ...(options.extraSourceUserIds ?? []),
      ...unboundSourceIds,
    ]),
  ].filter((id) => id !== targetUserId);

  const eligibility: Record<string, "phone" | "sms" | "unbound" | "wechat"> =
    {};
  for (const source of sourceInfos) eligibility[source.id] = "phone";
  for (const source of sourceAccounts)
    if (!eligibility[source.userId]) eligibility[source.userId] = "sms";
  for (const id of candidateIds)
    if (!eligibility[id])
      eligibility[id] = unboundSourceIds.has(id) ? "unbound" : "phone";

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
  if (options.rejectConflicts && sourceUserIds.length > 0)
    throw new Error("手机号已被其他账号使用");
  const sourceEligibility = Object.fromEntries(
    sourceUserIds.map((id) => [id, eligibility[id] ?? "phone"]),
  );

  const highestRole = await highestRoleFor(DB, targetUserId, sourceUserIds);
  const adminByPhone =
    !options.suppressAdminPromotion &&
    (await resolveAdminRole(KV, phone, "customer")) === "admin";
  const finalRole = options.suppressAdminPromotion
    ? highestRole
    : await resolveAdminRole(KV, phone, highestRole);
  // Only the explicit admin-phone list may override the privilege policy;
  // role inheritance from a source account cannot (see mergeUsersInto).
  const roleOverride = adminByPhone ? "admin" : undefined;

  const { mergedUserIds, promoted, promotedVersion } = await mergeUsersInto(
    DB,
    targetUserId,
    sourceUserIds,
    {
      finalRole: roleOverride,
      bindAccount: options.bindAccount,
      claimPhone: options.claimPhone,
      expectedPhone: phone,
      sourceEligibility,
      createTarget: options.createTarget,
      rebindPhone: options.rebindPhone,
      manageSmsAccount: options.manageSmsAccount,
      requireExistingSmsAccount: options.requireExistingSmsAccount,
      profileUpdate: options.profileUpdate,
      extraStatements: options.extraStatements,
      extraPreConditions: options.extraPreConditions,
      expectedAuthVersion: options.expectedAuthVersion,
      oauthBinding: options.oauthBinding,
    },
  );

  return {
    merged: mergedUserIds.length > 0,
    mergedUserIds,
    role: finalRole,
    promoted,
    promotedVersion,
  };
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
  options: {
    expectedAuthVersion?: number;
    oauthBinding?: {
      provider: string;
      providerAccountId: string;
      userId: string;
    };
    onClaimInserted?: (claim: {
      writeToken: string;
      unionid: string;
      userId: string;
    }) => void;
  } = {},
): Promise<MergeResult> {
  const d = db(DB);

  // D1 is the authoritative UnionID ownership map. KV is only a legacy cache
  // and is never used as proof that a source account still owns this UnionID.
  const claim = await d
    .select({ userId: wechatUnionidClaims.userId })
    .from(wechatUnionidClaims)
    .where(eq(wechatUnionidClaims.unionid, unionid))
    .get();
  const sourceUserIds =
    claim && claim.userId !== targetUserId ? [claim.userId] : [];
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
    if (claim && claim.userId !== targetUserId)
      throw new IdentityConflictError("UnionID 已归属其他账号");
    if (options.oauthBinding) {
      const bound = await DB.prepare(
        `SELECT 1 AS ok FROM account a JOIN "user" u ON u.id = a.userId
         WHERE a.provider = ? AND a.providerAccountId = ? AND a.userId = ?
           AND u.disabled = 0 AND u.auth_version = ?`,
      )
        .bind(
          options.oauthBinding.provider,
          options.oauthBinding.providerAccountId,
          options.oauthBinding.userId,
          options.expectedAuthVersion ?? -1,
        )
        .first<{ ok: number }>();
      if (!bound)
        throw new IdentityConflictError(
          "OAuth 绑定已失效，拒绝建立 UnionID claim",
        );
    }
    let newClaim:
      | { writeToken: string; unionid: string; userId: string }
      | undefined;
    if (!claim) {
      const now = Date.now();
      const writeToken = crypto.randomUUID();
      let inserted: { results?: Array<{ write_token: string }> };
      if (options.oauthBinding && options.expectedAuthVersion !== undefined) {
        inserted = await DB.prepare(
          `INSERT OR IGNORE INTO wechat_unionid_claims(unionid,user_id,updated_at,write_token)
           SELECT ?,?,?,? WHERE EXISTS (
             SELECT 1 FROM account a JOIN "user" u ON u.id = a.userId
             WHERE a.provider = ? AND a.providerAccountId = ? AND a.userId = ?
               AND u.disabled = 0 AND u.auth_version = ?
           )
           RETURNING write_token`,
        )
          .bind(
            unionid,
            targetUserId,
            now,
            writeToken,
            options.oauthBinding.provider,
            options.oauthBinding.providerAccountId,
            options.oauthBinding.userId,
            options.expectedAuthVersion,
          )
          .all<{ write_token: string }>();
      } else {
        inserted = await DB.prepare(
          `INSERT OR IGNORE INTO wechat_unionid_claims(unionid,user_id,updated_at,write_token)
           VALUES (?,?,?,?)
           RETURNING write_token`,
        )
          .bind(unionid, targetUserId, now, writeToken)
          .all<{ write_token: string }>();
      }
      const row = inserted.results?.[0];
      if (row) {
        newClaim = {
          writeToken: row.write_token,
          unionid,
          userId: targetUserId,
        };
        // Record immediately, before any owner/role query can throw.
        options.onClaimInserted?.(newClaim);
      }
      const owner = await d
        .select({ userId: wechatUnionidClaims.userId })
        .from(wechatUnionidClaims)
        .where(eq(wechatUnionidClaims.unionid, unionid))
        .get();
      if (!owner || owner.userId !== targetUserId)
        throw new IdentityConflictError("UnionID 归属发生并发变化");
    }
    await putUnionidCache(KV, unionid, targetUserId);
    const targetUser = await d.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, targetUserId),
      columns: { role: true },
    });
    return {
      merged: false,
      mergedUserIds: [],
      role: targetUser?.role ?? "customer",
      newClaim,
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
    targetInfo?.phone &&
    (await resolveAdminRole(KV, targetInfo.phone, "customer")) === "admin"
      ? "admin"
      : undefined;

  const { mergedUserIds, promoted, promotedVersion } = await mergeUsersInto(
    DB,
    targetUserId,
    enabledSourceUserIds,
    {
      finalRole: roleOverride,
      unionidClaim: unionid,
      createMinimalTargetProfile: true,
      expectedAuthVersion: options.expectedAuthVersion,
      oauthBinding: options.oauthBinding,
      sourceEligibility: Object.fromEntries(
        enabledSourceUserIds.map((id) => [id, "unionid" as const]),
      ),
    },
  );

  // Update KV as a best-effort cache; failures must not turn a committed
  // identity decision into a non-fatal login bypass.
  await putUnionidCache(KV, unionid, targetUserId);

  return {
    merged: mergedUserIds.length > 0,
    mergedUserIds,
    role: finalRole,
    promoted,
    promotedVersion,
  };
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
  let adminPhonesRaw: string | null = null;
  try {
    adminPhonesRaw = await KV.get(ADMIN_PHONES_KV_KEY);
  } catch (error) {
    // KV is only a cache; a cache outage must not turn an identity result
    // into an exception that the login callback could swallow.
    console.error("[phoneMerge] admin phone cache unavailable", error);
    return currentRole;
  }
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

async function putUnionidCache(
  KV: KVNamespace,
  unionid: string,
  userId: string,
) {
  try {
    await KV.put(`unionid:${unionid}`, userId, {
      expirationTtl: 86400 * 365,
    });
  } catch (error) {
    console.error("[phoneMerge] unionid cache write failed", error);
  }
}
