-- 0082: track board-game sync batches and index sync lookups.
--
-- Batches are keyed by the sync date (client ISO timestamp converted to epoch
-- milliseconds). staging -> complete (terminal empty page seen) -> consumed
-- (wake applied). The CHECK-constrained guard column is flipped inside the
-- wake batch to abort and roll back on mixed positive inventory statuses.
CREATE TABLE IF NOT EXISTS `board_game_sync_batches` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`date` integer NOT NULL UNIQUE,
	`status` text DEFAULT 'staging' NOT NULL CHECK (`status` IN ('staging','complete','consumed','failed')),
	`next_page` integer DEFAULT 0 NOT NULL,
	`total_fetched` integer DEFAULT 0 NOT NULL,
	`claim_token` text,
	`guard` integer DEFAULT 0 NOT NULL CHECK (`guard` = 0),
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_board_game_sync_batches_status` ON `board_game_sync_batches` (`status`,`updated_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_board_games_sync` ON `board_games_table` (`gstone_id`,`removeDate`,`id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_board_games_remove_date` ON `board_games_table` (`removeDate`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_actives_board_game_id` ON `actives` (`board_game_id`);
