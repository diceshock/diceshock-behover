-- Durable retry scheduling for OAuth cleanup jobs.
ALTER TABLE oauth_cleanup_jobs ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;
UPDATE oauth_cleanup_jobs SET next_attempt_at = created_at WHERE next_attempt_at = 0;
CREATE INDEX IF NOT EXISTS idx_oauth_cleanup_jobs_next_attempt
  ON oauth_cleanup_jobs(next_attempt_at, created_at);
