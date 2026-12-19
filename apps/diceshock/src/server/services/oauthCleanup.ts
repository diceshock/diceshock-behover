export type OAuthCleanupMarker = {
  createdUserId: string | null;
  linked: {
    provider: string;
    providerAccountId: string;
    userId: string;
    writeToken: string;
  } | null;
  newClaim: { writeToken: string; unionid: string; userId: string } | null;
};

export async function enqueueOAuthCleanup(
  DB: D1Database,
  marker: OAuthCleanupMarker,
  error: unknown,
) {
  const message = error instanceof Error ? error.message : String(error);
  const now = Date.now();
  try {
    await DB.prepare(
      `INSERT INTO oauth_cleanup_jobs(
        id, account_write_token, account_user_id, account_provider,
        account_provider_id, claim_write_token, claim_unionid, claim_user_id,
        created_user_id, created_at, attempts, last_error, next_attempt_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    )
      .bind(
        crypto.randomUUID(),
        marker.linked?.writeToken ?? null,
        marker.linked?.userId ?? null,
        marker.linked?.provider ?? null,
        marker.linked?.providerAccountId ?? null,
        marker.newClaim?.writeToken ?? null,
        marker.newClaim?.unionid ?? null,
        marker.newClaim?.userId ?? null,
        marker.createdUserId,
        now,
        message.slice(0, 1000),
        now,
      )
      .run();
  } catch (enqueueError) {
    console.error("[oauth-cleanup] failed to enqueue job", enqueueError);
  }
}

/**
 * Independent inspection pass with a persistent cursor. Unlike the scheduled
 * pass it advances past failed heads, so a job whose attempt bookkeeping is
 * broken cannot block later jobs forever. It still only touches exact tokens.
 */
function retryBackoffMs(attempts: number) {
  return Math.min(300_000, 1000 * 2 ** Math.min(attempts, 8));
}

export async function processOAuthCleanupCursor(
  DB: D1Database,
  limit = 2,
  attemptedIds?: ReadonlySet<string>,
) {
  const now = Date.now();
  const state = await DB.prepare(
    "SELECT cursor_created_at, cursor_id FROM oauth_cleanup_state WHERE id = 1",
  ).first<{ cursor_created_at: number; cursor_id: string }>();
  const cursorAt = state?.cursor_created_at ?? 0;
  const cursorId = state?.cursor_id ?? "";
  const jobs = await DB.prepare(
    `SELECT id, account_write_token, account_user_id, account_provider,
      account_provider_id, claim_write_token, claim_unionid, claim_user_id,
      created_user_id, attempts, created_at
     FROM oauth_cleanup_jobs
     WHERE attempts < 10 AND next_attempt_at <= ? AND (
       created_at > ? OR (created_at = ? AND id > ?)
     )
     ORDER BY created_at ASC, id ASC LIMIT ?`,
  )
    .bind(now, cursorAt, cursorAt, cursorId, limit)
    .all<CleanupJob & { created_at: number }>();
  const list = jobs.results ?? [];
  if (list.length === 0) {
    if (cursorAt !== 0 || cursorId !== "") {
      await DB.prepare(
        "UPDATE oauth_cleanup_state SET cursor_created_at=0, cursor_id='' WHERE id=1",
      ).run();
    }
    return;
  }
  const last = list[list.length - 1];
  await DB.prepare(
    "UPDATE oauth_cleanup_state SET cursor_created_at=?, cursor_id=? WHERE id=1",
  )
    .bind(
      list.length < limit ? 0 : last.created_at,
      list.length < limit ? "" : last.id,
    )
    .run();
  for (const job of list) {
    // The scheduled pass and cursor share one request-scoped attempted set.
    // Skipped jobs still advance the cursor so they cannot block later jobs.
    if (attemptedIds?.has(job.id)) continue;
    try {
      const statements: D1PreparedStatement[] = [];
      if (
        job.account_write_token &&
        job.account_user_id &&
        job.account_provider &&
        job.account_provider_id
      ) {
        statements.push(
          DB.prepare(
            `DELETE FROM account WHERE write_token = ? AND userId = ? AND provider = ? AND providerAccountId = ?`,
          ).bind(
            job.account_write_token,
            job.account_user_id,
            job.account_provider,
            job.account_provider_id,
          ),
        );
      }
      if (job.claim_write_token && job.claim_unionid && job.claim_user_id) {
        statements.push(
          DB.prepare(
            `DELETE FROM wechat_unionid_claims WHERE write_token = ? AND unionid = ? AND user_id = ?`,
          ).bind(job.claim_write_token, job.claim_unionid, job.claim_user_id),
        );
      }
      if (job.created_user_id) {
        const id = job.created_user_id;
        statements.push(
          DB.prepare(
            `DELETE FROM "user" WHERE id = ? AND NOT EXISTS (SELECT 1 FROM account WHERE userId = ?) AND NOT EXISTS (SELECT 1 FROM user_info WHERE id = ?) AND NOT EXISTS (SELECT 1 FROM wechat_unionid_claims WHERE user_id = ?)`,
          ).bind(id, id, id, id),
        );
      }
      statements.push(
        DB.prepare("DELETE FROM oauth_cleanup_jobs WHERE id = ?").bind(job.id),
      );
      await DB.batch(statements);
    } catch (error) {
      console.error(
        `[oauth-cleanup:alert] cursor pass job ${job.id} failed`,
        error,
      );
      try {
        await DB.prepare(
          `UPDATE oauth_cleanup_jobs SET attempts = attempts + 1,
           next_attempt_at = ?, last_error = ? WHERE id = ?`,
        )
          .bind(
            Date.now() + retryBackoffMs(job.attempts),
            String(error).slice(0, 1000),
            job.id,
          )
          .run();
      } catch (bookkeepingError) {
        console.error(
          `[oauth-cleanup:alert] cursor pass bookkeeping failed for ${job.id}`,
          bookkeepingError,
        );
      }
    }
  }
}

export async function getOAuthCleanupHealth(DB: D1Database) {
  const now = Date.now();
  return DB.prepare(
    `SELECT
      COALESCE(SUM(CASE WHEN attempts >= 10 THEN 1 ELSE 0 END), 0) AS quarantined,
      COALESCE(SUM(CASE WHEN attempts < 10 AND next_attempt_at <= ? THEN 1 ELSE 0 END), 0) AS due,
      MIN(CASE WHEN attempts < 10 THEN next_attempt_at END) AS oldest_next_attempt_at,
      (SELECT last_error FROM oauth_cleanup_jobs
        WHERE last_error IS NOT NULL
        ORDER BY next_attempt_at DESC, created_at DESC LIMIT 1) AS last_error
     FROM oauth_cleanup_jobs`,
  )
    .bind(now)
    .first<{
      quarantined: number;
      due: number;
      oldest_next_attempt_at: number | null;
      last_error: string | null;
    }>();
}

type CleanupJob = {
  id: string;
  account_write_token: string | null;
  account_user_id: string | null;
  account_provider: string | null;
  account_provider_id: string | null;
  claim_write_token: string | null;
  claim_unionid: string | null;
  claim_user_id: string | null;
  created_user_id: string | null;
  attempts: number;
};

/**
 * Idempotent recovery of failed OAuth compensations. A job only deletes rows
 * carrying the exact per-insert write token recorded by the failed request;
 * user deletion is still guarded by absence of account/profile/claim rows.
 */
export async function processPendingOAuthCleanups(
  DB: D1Database,
  limit = 5,
  maxMs = 25,
  attemptedIds?: Set<string>,
) {
  const startedAt = Date.now();
  const now = startedAt;
  // Retry jobs are scheduled by next_attempt_at. A due old job always sorts
  // before newly enqueued jobs (whose next_attempt_at equals created_at at a
  // later instant), so continuous new failures cannot starve retries.
  const jobs = await DB.prepare(
    `SELECT id, account_write_token, account_user_id, account_provider,
      account_provider_id, claim_write_token, claim_unionid, claim_user_id,
      created_user_id, attempts
     FROM oauth_cleanup_jobs
     WHERE attempts < 10 AND next_attempt_at <= ?
     ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?`,
  )
    .bind(now, limit)
    .all<CleanupJob>();
  if (Date.now() - startedAt >= maxMs) return;
  for (const job of jobs.results ?? []) {
    if (Date.now() - startedAt >= maxMs) break;
    attemptedIds?.add(job.id);
    try {
      const statements: D1PreparedStatement[] = [];
      if (
        job.account_write_token &&
        job.account_user_id &&
        job.account_provider &&
        job.account_provider_id
      ) {
        statements.push(
          DB.prepare(
            `DELETE FROM account WHERE write_token = ? AND userId = ?
              AND provider = ? AND providerAccountId = ?`,
          ).bind(
            job.account_write_token,
            job.account_user_id,
            job.account_provider,
            job.account_provider_id,
          ),
        );
      }
      if (job.claim_write_token && job.claim_unionid && job.claim_user_id) {
        statements.push(
          DB.prepare(
            `DELETE FROM wechat_unionid_claims WHERE write_token = ?
              AND unionid = ? AND user_id = ?`,
          ).bind(job.claim_write_token, job.claim_unionid, job.claim_user_id),
        );
      }
      if (job.created_user_id) {
        const id = job.created_user_id;
        statements.push(
          DB.prepare(
            `DELETE FROM "user" WHERE id = ?
              AND NOT EXISTS (SELECT 1 FROM account WHERE userId = ?)
              AND NOT EXISTS (SELECT 1 FROM user_info WHERE id = ?)
              AND NOT EXISTS (SELECT 1 FROM wechat_unionid_claims WHERE user_id = ?)`,
          ).bind(id, id, id, id),
        );
      }
      // Completion is committed in the same batch as the cleanup.
      statements.push(
        DB.prepare("DELETE FROM oauth_cleanup_jobs WHERE id = ?").bind(job.id),
      );
      await DB.batch(statements);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[oauth-cleanup] job ${job.id} failed`, error);
      try {
        // Atomic increment avoids lost updates when consumers race. Backoff
        // uses the pre-read attempt number only for scheduling, never as the
        // count of record.
        const backoffMs = retryBackoffMs(job.attempts);
        await DB.prepare(
          `UPDATE oauth_cleanup_jobs
           SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?
           WHERE id = ?`,
        )
          .bind(Date.now() + backoffMs, message.slice(0, 1000), job.id)
          .run();
      } catch (bookkeepingError) {
        console.error(
          `[oauth-cleanup:alert] job ${job.id} attempt bookkeeping failed`,
          bookkeepingError,
        );
      }
    }
  }
}
