-- Cursor for the independent inspection pass that bypasses a poisoned due head.
CREATE TABLE IF NOT EXISTS oauth_cleanup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor_created_at INTEGER NOT NULL DEFAULT 0,
  cursor_id TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO oauth_cleanup_state(id, cursor_created_at, cursor_id)
VALUES (1, 0, '');
