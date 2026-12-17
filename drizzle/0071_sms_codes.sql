-- One-time, rate-limited SMS codes. KV remains a short-lived compatibility
-- cache; D1 is the authoritative code/attempt/consumption store.
CREATE TABLE IF NOT EXISTS sms_codes (
  phone TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER
);
