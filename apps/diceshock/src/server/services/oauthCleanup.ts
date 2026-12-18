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
        const backoffMs = Math.min(
          300_000,
          1000 * 2 ** Math.min(job.attempts, 8),
        );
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
