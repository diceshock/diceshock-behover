-- 0079: repair two production drift gaps found while testing the miniapp.
--
-- 1) d1_migrations already records 0044, but `actives` is missing
--    `is_system_recommended`: every createActive fails with
--    "table actives has no column named is_system_recommended".
--    SQLite has no ADD COLUMN IF NOT EXISTS, so rebuild `actives` together with
--    the table that references it (the same strategy as 0060).
--
--    Two pieces of state are affected by the rebuild and restored below:
--    * `preference_push_log.active_id` has ON DELETE SET NULL, so DROP TABLE
--      `actives` would null every existing push link. They are backed up in
--      `push_active_0079` before the drop and restored afterwards.
--    * Rows that were system recommendations lose their flag with the old
--      table. Only the recommendation cron ever sets that flag: it always uses
--      creator_id = SYSTEM_USER_ID and titles starting with "[推荐] 周". Those
--      rows are restored to 1. The production `actives` table is empty today,
--      so this is a best-effort restoration for other environments.
--
--    The 0044 tables are re-created with IF NOT EXISTS first, so a partially
--    applied 0044 also has the push log structure this migration depends on.
--
-- 2) 0043 created `stores`, but production never received the two real stores
--    (no seed ever ran). Store ids are only used when free: if `store_001` is
--    already taken by another code, a fresh id is generated for the missing
--    store instead of silently skipping it. Existing stores matching by code
--    are kept as-is. A final guard aborts the migration if either store
--    `gg`/`jdk` is still missing.

CREATE TABLE IF NOT EXISTS `user_preferences` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`raw_text` text NOT NULL,
	`rrule` text NOT NULL,
	`categories` text NOT NULL,
	`player_count` integer,
	`enabled` integer NOT NULL,
	`created_at` integer,
	`updated_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_user_preferences_user_id` ON `user_preferences` (`user_id`);
CREATE TABLE IF NOT EXISTS `preference_push_log` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`preference_id` text,
	`active_id` text,
	`push_type` text NOT NULL,
	`push_date` text NOT NULL,
	`sent_at` integer NOT NULL,
	`message_summary` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`preference_id`) REFERENCES `user_preferences`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`active_id`) REFERENCES `actives`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_push_log_user_date` ON `preference_push_log` (`user_id`, `push_date`);
--> statement-breakpoint
DROP TABLE IF EXISTS `push_active_0079`;
--> statement-breakpoint
CREATE TABLE `push_active_0079` AS
SELECT `id`, `active_id` FROM `preference_push_log` WHERE `active_id` IS NOT NULL;
--> statement-breakpoint
DROP TABLE IF EXISTS `actives_new`;
DROP TABLE IF EXISTS `active_registrations_new`;
--> statement-breakpoint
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
UPDATE `actives`
SET `is_system_recommended` = 1
WHERE `creator_id` = '00000000-0000-4000-a000-000000000001'
	AND `title` LIKE '[推荐] 周%';
--> statement-breakpoint
UPDATE `preference_push_log`
SET `active_id` = (
	SELECT `backup`.`active_id`
	FROM `push_active_0079` AS `backup`
	WHERE `backup`.`id` = `preference_push_log`.`id`
)
WHERE `id` IN (SELECT `id` FROM `push_active_0079`);
--> statement-breakpoint
DROP TABLE `push_active_0079`;
--> statement-breakpoint
INSERT INTO `stores` (`id`, `code`, `name`, `address`, `is_active`, `created_at`)
SELECT
	CASE
		WHEN EXISTS (SELECT 1 FROM `stores` WHERE `id` = 'store_001')
		THEN lower(hex(randomblob(16)))
		ELSE 'store_001'
	END,
	'gg', '光谷天地店', '武汉市洪山区高新二路光谷总部国际2栋203', 1,
	unixepoch('now') * 1000
WHERE NOT EXISTS (SELECT 1 FROM `stores` WHERE `code` = 'gg');
--> statement-breakpoint
INSERT INTO `stores` (`id`, `code`, `name`, `address`, `is_active`, `created_at`)
SELECT
	CASE
		WHEN EXISTS (SELECT 1 FROM `stores` WHERE `id` = 'store_002')
		THEN lower(hex(randomblob(16)))
		ELSE 'store_002'
	END,
	'jdk', '街道口店', '武汉市洪山区珞南街道阜华大厦C座2103', 1,
	unixepoch('now') * 1000
WHERE NOT EXISTS (SELECT 1 FROM `stores` WHERE `code` = 'jdk');
--> statement-breakpoint
DROP TABLE IF EXISTS `_stores_seed_guard_0079`;
CREATE TABLE `_stores_seed_guard_0079` (
	`ok` INTEGER NOT NULL,
	CONSTRAINT `stores_gg_and_jdk_must_exist_after_0079` CHECK (`ok` = 1)
);
--> statement-breakpoint
INSERT INTO `_stores_seed_guard_0079` (`ok`)
SELECT CASE
	WHEN EXISTS (SELECT 1 FROM `stores` WHERE `code` = 'gg')
	AND EXISTS (SELECT 1 FROM `stores` WHERE `code` = 'jdk')
	THEN 1 ELSE 0 END;
--> statement-breakpoint
DROP TABLE `_stores_seed_guard_0079`;
