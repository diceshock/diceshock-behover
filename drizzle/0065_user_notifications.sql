CREATE TABLE IF NOT EXISTS user_notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  read_at INTEGER,
  create_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_notifications_user
  ON user_notifications(user_id, create_at);
