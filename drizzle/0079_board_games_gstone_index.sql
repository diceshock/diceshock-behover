CREATE INDEX IF NOT EXISTS idx_board_games_gstone_id_remove_date
  ON board_games_table(gstone_id, removeDate);
