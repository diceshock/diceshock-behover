-- Durable per-insert tokens so compensating cleanup cannot delete a later row
-- that reuses the same business key (and possibly SQLite rowid).
ALTER TABLE account ADD COLUMN write_token TEXT;
ALTER TABLE wechat_unionid_claims ADD COLUMN write_token TEXT;
