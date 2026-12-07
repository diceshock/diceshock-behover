-- Uniqueness guards requested in PR #26 review (P1-02).
-- Before applying to staging/production, check for duplicates:
--   SELECT active_id, user_id, count(*) FROM active_registrations
--   GROUP BY active_id, user_id HAVING count(*) > 1;
--   SELECT store_id, board_game_id, count(*) FROM store_inventory
--   GROUP BY store_id, board_game_id HAVING count(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_registrations_active_user
  ON active_registrations(active_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_store_inventory_store_game
  ON store_inventory(store_id, board_game_id);
CREATE INDEX IF NOT EXISTS idx_actives_date_time
  ON actives(date, time, id);
CREATE INDEX IF NOT EXISTS idx_active_registrations_user
  ON active_registrations(user_id);
