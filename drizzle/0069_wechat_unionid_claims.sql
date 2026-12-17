-- Durable UnionID ownership used by mergeByUnionid. KV remains a cache for
-- legacy lookups, but D1 is the authoritative mapping asserted by merges.
CREATE TABLE IF NOT EXISTS wechat_unionid_claims (
  unionid TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
