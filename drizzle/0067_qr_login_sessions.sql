-- QR login sessions: a D1-backed state machine so confirmation and exchange
-- are atomic (pending -> confirmed -> consumed) instead of relying on KV
-- get/put/delete, which has no compare-and-swap semantics.
CREATE TABLE IF NOT EXISTS qr_login_sessions (
  id TEXT PRIMARY KEY,
  creator_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  user_id TEXT,
  confirm_token TEXT,
  expires_at INTEGER NOT NULL,
  create_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qr_login_sessions_expires
  ON qr_login_sessions(expires_at);
