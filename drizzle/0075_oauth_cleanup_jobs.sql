-- Persistent compensation queue for OAuth users/links/claims that could not be
-- cleaned up within the originating request.
CREATE TABLE IF NOT EXISTS oauth_cleanup_jobs (
  id TEXT PRIMARY KEY,
  account_write_token TEXT,
  account_user_id TEXT,
  account_provider TEXT,
  account_provider_id TEXT,
  claim_write_token TEXT,
  claim_unionid TEXT,
  claim_user_id TEXT,
  created_user_id TEXT,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_oauth_cleanup_jobs_created_at
  ON oauth_cleanup_jobs(created_at);
