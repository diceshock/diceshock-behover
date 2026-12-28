-- 0080: seed the default TRPG rooms confirmed by the store owner on
-- 2026-12-28: 光谷天地店 has four rooms, 街道口店 has three rooms, and the
-- owner does not differentiate them by size for now. All rooms use capacity 6
-- (the maximum TRPG session capacity) so every room can host any session.
--
-- Only schedulable rooms count: an existing room must be fixed / trpg /
-- active / capacity >= 6. Any existing store room that is inactive, low
-- capacity or has another type aborts the migration (never silently enabled or
-- topped up around), as does having more rooms than the confirmed count. The
-- migration only tops up each store to its confirmed count and skips room
-- names that already exist for that store (real rooms with other ids are kept,
-- not duplicated). Table codes are chosen from TRPG22..TRPG39 and skip any code
-- already used by another table, so a fixed code can never be duplicated.
-- INSERT statements are guarded by the current room count and id, making the
-- migration safe to re-run. Final guards require both physical and schedulable
-- room counts to reach the confirmed target.

--> statement-breakpoint
DROP TABLE IF EXISTS `_rooms_guard_invalid_0080`;
CREATE TABLE `_rooms_guard_invalid_0080` (
	`ok` INTEGER NOT NULL,
	CONSTRAINT `existing_trpg_rooms_must_be_fixed_active_capacity_at_least_6` CHECK (`ok` = 1)
);
--> statement-breakpoint
INSERT INTO `_rooms_guard_invalid_0080` (`ok`)
SELECT CASE WHEN EXISTS (
	SELECT 1 FROM `tables` t JOIN `stores` s ON s.`id` = t.`store_id`
	WHERE s.`code` IN ('gg','jdk') AND t.`scope` = 'trpg'
		AND (t.`type` <> 'fixed' OR t.`status` <> 'active' OR t.`capacity` < 6)
) THEN 0 ELSE 1 END;
--> statement-breakpoint
DROP TABLE `_rooms_guard_invalid_0080`;
--> statement-breakpoint
DROP TABLE IF EXISTS `_rooms_guard_excess_0080`;
CREATE TABLE `_rooms_guard_excess_0080` (
	`ok` INTEGER NOT NULL,
	CONSTRAINT `existing_trpg_rooms_exceed_confirmed_count` CHECK (`ok` = 1)
);
--> statement-breakpoint
INSERT INTO `_rooms_guard_excess_0080` (`ok`)
SELECT CASE WHEN EXISTS (
	SELECT 1 FROM `stores` s
	WHERE s.`code` IN ('gg','jdk')
		AND (SELECT count(*) FROM `tables` t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg') >
			CASE s.`code` WHEN 'gg' THEN 4 ELSE 3 END
) THEN 0 ELSE 1 END;
--> statement-breakpoint
DROP TABLE `_rooms_guard_excess_0080`;
INSERT INTO `tables` (`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`, `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-gg-1', '跑团包间 1', 'fixed', 'trpg', 'active', 6, NULL,
	(
		SELECT column1 FROM (VALUES ('TRPG22'),('TRPG23'),('TRPG24'),('TRPG25'),('TRPG26'),('TRPG27'),('TRPG28'),('TRPG29'),('TRPG32'),('TRPG33'),('TRPG34'),('TRPG35'),('TRPG36'),('TRPG37'),('TRPG38'),('TRPG39')) AS candidates
		WHERE NOT EXISTS (SELECT 1 FROM `tables` AS used WHERE used.code = candidates.column1)
		ORDER BY 1 LIMIT 1
	),
	s.`id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` AS s
WHERE s.`code` = 'gg'
	AND (SELECT count(*) FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg') < 4
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg' AND t.`name` = '跑团包间 1')
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`id` = 'trpg-table-gg-1');
--> statement-breakpoint
INSERT INTO `tables` (`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`, `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-gg-2', '跑团包间 2', 'fixed', 'trpg', 'active', 6, NULL,
	(
		SELECT column1 FROM (VALUES ('TRPG22'),('TRPG23'),('TRPG24'),('TRPG25'),('TRPG26'),('TRPG27'),('TRPG28'),('TRPG29'),('TRPG32'),('TRPG33'),('TRPG34'),('TRPG35'),('TRPG36'),('TRPG37'),('TRPG38'),('TRPG39')) AS candidates
		WHERE NOT EXISTS (SELECT 1 FROM `tables` AS used WHERE used.code = candidates.column1)
		ORDER BY 1 LIMIT 1
	),
	s.`id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` AS s
WHERE s.`code` = 'gg'
	AND (SELECT count(*) FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg') < 4
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg' AND t.`name` = '跑团包间 2')
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`id` = 'trpg-table-gg-2');
--> statement-breakpoint
INSERT INTO `tables` (`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`, `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-gg-3', '跑团包间 3', 'fixed', 'trpg', 'active', 6, NULL,
	(
		SELECT column1 FROM (VALUES ('TRPG22'),('TRPG23'),('TRPG24'),('TRPG25'),('TRPG26'),('TRPG27'),('TRPG28'),('TRPG29'),('TRPG32'),('TRPG33'),('TRPG34'),('TRPG35'),('TRPG36'),('TRPG37'),('TRPG38'),('TRPG39')) AS candidates
		WHERE NOT EXISTS (SELECT 1 FROM `tables` AS used WHERE used.code = candidates.column1)
		ORDER BY 1 LIMIT 1
	),
	s.`id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` AS s
WHERE s.`code` = 'gg'
	AND (SELECT count(*) FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg') < 4
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg' AND t.`name` = '跑团包间 3')
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`id` = 'trpg-table-gg-3');
--> statement-breakpoint
INSERT INTO `tables` (`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`, `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-gg-4', '跑团包间 4', 'fixed', 'trpg', 'active', 6, NULL,
	(
		SELECT column1 FROM (VALUES ('TRPG22'),('TRPG23'),('TRPG24'),('TRPG25'),('TRPG26'),('TRPG27'),('TRPG28'),('TRPG29'),('TRPG32'),('TRPG33'),('TRPG34'),('TRPG35'),('TRPG36'),('TRPG37'),('TRPG38'),('TRPG39')) AS candidates
		WHERE NOT EXISTS (SELECT 1 FROM `tables` AS used WHERE used.code = candidates.column1)
		ORDER BY 1 LIMIT 1
	),
	s.`id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` AS s
WHERE s.`code` = 'gg'
	AND (SELECT count(*) FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg') < 4
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg' AND t.`name` = '跑团包间 4')
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`id` = 'trpg-table-gg-4');
--> statement-breakpoint
INSERT INTO `tables` (`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`, `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-jdk-1', '跑团包间 1', 'fixed', 'trpg', 'active', 6, NULL,
	(
		SELECT column1 FROM (VALUES ('TRPG22'),('TRPG23'),('TRPG24'),('TRPG25'),('TRPG26'),('TRPG27'),('TRPG28'),('TRPG29'),('TRPG32'),('TRPG33'),('TRPG34'),('TRPG35'),('TRPG36'),('TRPG37'),('TRPG38'),('TRPG39')) AS candidates
		WHERE NOT EXISTS (SELECT 1 FROM `tables` AS used WHERE used.code = candidates.column1)
		ORDER BY 1 LIMIT 1
	),
	s.`id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` AS s
WHERE s.`code` = 'jdk'
	AND (SELECT count(*) FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg') < 3
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg' AND t.`name` = '跑团包间 1')
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`id` = 'trpg-table-jdk-1');
--> statement-breakpoint
INSERT INTO `tables` (`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`, `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-jdk-2', '跑团包间 2', 'fixed', 'trpg', 'active', 6, NULL,
	(
		SELECT column1 FROM (VALUES ('TRPG22'),('TRPG23'),('TRPG24'),('TRPG25'),('TRPG26'),('TRPG27'),('TRPG28'),('TRPG29'),('TRPG32'),('TRPG33'),('TRPG34'),('TRPG35'),('TRPG36'),('TRPG37'),('TRPG38'),('TRPG39')) AS candidates
		WHERE NOT EXISTS (SELECT 1 FROM `tables` AS used WHERE used.code = candidates.column1)
		ORDER BY 1 LIMIT 1
	),
	s.`id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` AS s
WHERE s.`code` = 'jdk'
	AND (SELECT count(*) FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg') < 3
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg' AND t.`name` = '跑团包间 2')
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`id` = 'trpg-table-jdk-2');
--> statement-breakpoint
INSERT INTO `tables` (`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`, `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-jdk-3', '跑团包间 3', 'fixed', 'trpg', 'active', 6, NULL,
	(
		SELECT column1 FROM (VALUES ('TRPG22'),('TRPG23'),('TRPG24'),('TRPG25'),('TRPG26'),('TRPG27'),('TRPG28'),('TRPG29'),('TRPG32'),('TRPG33'),('TRPG34'),('TRPG35'),('TRPG36'),('TRPG37'),('TRPG38'),('TRPG39')) AS candidates
		WHERE NOT EXISTS (SELECT 1 FROM `tables` AS used WHERE used.code = candidates.column1)
		ORDER BY 1 LIMIT 1
	),
	s.`id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` AS s
WHERE s.`code` = 'jdk'
	AND (SELECT count(*) FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg') < 3
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`store_id` = s.`id` AND t.`scope` = 'trpg' AND t.`name` = '跑团包间 3')
	AND NOT EXISTS (SELECT 1 FROM `tables` AS t WHERE t.`id` = 'trpg-table-jdk-3');
DROP TABLE IF EXISTS `_rooms_seed_guard_0080`;
CREATE TABLE `_rooms_seed_guard_0080` (
	`ok` INTEGER NOT NULL,
	CONSTRAINT `trpg_rooms_gg_4_jdk_3_must_be_schedulable_after_0080` CHECK (`ok` = 1)
);
--> statement-breakpoint
INSERT INTO `_rooms_seed_guard_0080` (`ok`)
SELECT CASE
	WHEN (SELECT count(*) FROM `tables` t JOIN `stores` s ON s.`id` = t.`store_id` WHERE s.`code` = 'gg' AND t.`scope` = 'trpg') = 4
	AND (SELECT count(*) FROM `tables` t JOIN `stores` s ON s.`id` = t.`store_id` WHERE s.`code` = 'gg' AND t.`scope` = 'trpg' AND t.`type` = 'fixed' AND t.`status` = 'active' AND t.`capacity` >= 6) = 4
	AND (SELECT count(*) FROM `tables` t JOIN `stores` s ON s.`id` = t.`store_id` WHERE s.`code` = 'jdk' AND t.`scope` = 'trpg') = 3
	AND (SELECT count(*) FROM `tables` t JOIN `stores` s ON s.`id` = t.`store_id` WHERE s.`code` = 'jdk' AND t.`scope` = 'trpg' AND t.`type` = 'fixed' AND t.`status` = 'active' AND t.`capacity` >= 6) = 3
	THEN 1 ELSE 0 END;
--> statement-breakpoint
DROP TABLE `_rooms_seed_guard_0080`;
