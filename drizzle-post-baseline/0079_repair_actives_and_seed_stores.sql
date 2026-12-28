-- 0079: repair two production drift gaps found while testing the miniapp.
--
-- 1) d1_migrations already records 0044, but `actives` is missing
--    `is_system_recommended`: every createActive fails with
--    "table actives has no column named is_system_recommended".
--    SQLite has no ADD COLUMN IF NOT EXISTS, so rebuild `actives` together with
--    the table that references it (the same strategy as 0060). Any
--    is_system_recommended value that exists is intentionally reset to 0:
--    production had no actives rows at the time of this migration, and the
--    column has only ever been written by the system-recommendation cron.
--
-- 2) 0043 created `stores`, but production never received the two real stores
--    (no seed ever ran). The miniapp store picker, host store filter and the
--    "确定门店与排期" flow all read this table. INSERT OR IGNORE keeps rows
--    that already exist (stores.code is unique) on other environments.

CREATE TABLE `actives_new` (
	`id` text PRIMARY KEY NOT NULL,
	`creator_id` text NOT NULL,
	`title` text NOT NULL,
	`board_game_id` text,
	`store_id` text,
	`date` text NOT NULL,
	`time` text,
	`max_players` integer NOT NULL,
	`content` text,
	`is_game` integer,
	`is_system_recommended` integer DEFAULT 0,
	`create_at` integer,
	`update_at` integer,
	`game_kind` TEXT NOT NULL DEFAULT 'board',
	`format` TEXT,
	`hidden_at` INTEGER,
	`hidden_reason` TEXT,
	FOREIGN KEY (`creator_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`board_game_id`) REFERENCES `board_games_table`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `actives_new` (
	`id`, `creator_id`, `title`, `board_game_id`, `store_id`, `date`, `time`,
	`max_players`, `content`, `is_game`, `is_system_recommended`, `create_at`,
	`update_at`, `game_kind`, `format`, `hidden_at`, `hidden_reason`
)
SELECT
	`id`, `creator_id`, `title`, `board_game_id`, `store_id`, `date`, `time`,
	`max_players`, `content`, `is_game`, 0, `create_at`, `update_at`,
	`game_kind`, `format`, `hidden_at`, `hidden_reason`
FROM `actives`;
--> statement-breakpoint
CREATE TABLE `active_registrations_new` (
	`id` text PRIMARY KEY NOT NULL,
	`active_id` text NOT NULL,
	`user_id` text NOT NULL,
	`is_watching` integer,
	`create_at` integer,
	FOREIGN KEY (`active_id`) REFERENCES `actives_new`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `active_registrations_new`
	(`id`, `active_id`, `user_id`, `is_watching`, `create_at`)
SELECT `id`, `active_id`, `user_id`, `is_watching`, `create_at`
FROM `active_registrations`;
--> statement-breakpoint
DROP TABLE `active_registrations`;
--> statement-breakpoint
DROP TABLE `actives`;
--> statement-breakpoint
ALTER TABLE `actives_new` RENAME TO `actives`;
--> statement-breakpoint
ALTER TABLE `active_registrations_new` RENAME TO `active_registrations`;
--> statement-breakpoint
CREATE INDEX `idx_actives_store_id` ON `actives` (`store_id`);
CREATE INDEX `idx_actives_date_time` ON `actives` (`date`, `time`, `id`);
CREATE INDEX `idx_active_registrations_user` ON `active_registrations` (`user_id`);
CREATE UNIQUE INDEX `uq_active_registrations_active_user`
	ON `active_registrations` (`active_id`, `user_id`);
--> statement-breakpoint
INSERT OR IGNORE INTO `stores`
	(`id`, `code`, `name`, `address`, `is_active`, `created_at`)
VALUES
	('store_001', 'gg', '光谷天地店', '武汉市洪山区高新二路光谷总部国际2栋203', 1, unixepoch('now') * 1000),
	('store_002', 'jdk', '街道口店', '武汉市洪山区珞南街道阜华大厦C座2103', 1, unixepoch('now') * 1000);
