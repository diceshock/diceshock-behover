CREATE INDEX IF NOT EXISTS idx_wechat_unionid_claims_user
  ON wechat_unionid_claims(user_id);
