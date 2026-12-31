-- 0080: seed the default TRPG rooms confirmed by the store owner on
-- 2026-12-28: 光谷天地店 has four rooms, 街道口店 has three rooms, and the
-- owner does not differentiate them by size for now. All rooms use capacity 6
-- (the maximum TRPG session capacity) so every room can host any session.
--
-- Existing rooms are validated first: a store's TRPG rooms must be fixed,
-- active and have capacity >= 6; a store with more rooms than the confirmed
-- count aborts the migration. A single set-based INSERT then tops up each
-- store to its confirmed count, skips existing ids/names, and assigns unique
-- table codes from TRPG22..TRPG39 in one pass. Re-running is a no-op and the
-- final guard requires both stores to be schedulable and at the target count.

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
--> statement-breakpoint
WITH `targets` (`store_code`, `room_num`, `target_count`) AS (
	VALUES
		('gg', 1, 4), ('gg', 2, 4), ('gg', 3, 4), ('gg', 4, 4),
		('jdk', 1, 3), ('jdk', 2, 3), ('jdk', 3, 3)
),
`eligible` AS (
	SELECT
		t.`store_code`,
		s.`id` AS `store_id`,
		t.`room_num`,
		'trpg-table-' || t.`store_code` || '-' || t.`room_num` AS `room_id`,
		'跑团包间 ' || t.`room_num` AS `room_name`,
		t.`target_count`,
		ROW_NUMBER() OVER (PARTITION BY t.`store_code` ORDER BY t.`room_num`) AS `store_rn`
	FROM `targets` t
	JOIN `stores` s ON s.`code` = t.`store_code`
	WHERE NOT EXISTS (
		SELECT 1 FROM `tables` used
		WHERE used.`id` = 'trpg-table-' || t.`store_code` || '-' || t.`room_num`
	)
	AND NOT EXISTS (
		SELECT 1 FROM `tables` used
		WHERE used.`store_id` = s.`id`
			AND used.`scope` = 'trpg'
			AND used.`name` = '跑团包间 ' || t.`room_num`
	)
),
`needed` AS (
	SELECT e.*,
		ROW_NUMBER() OVER (
			ORDER BY CASE e.`store_code` WHEN 'gg' THEN 1 ELSE 2 END, e.`room_num`
		) AS `global_rn`
	FROM `eligible` e
	WHERE e.`store_rn` <= e.`target_count` - (
		SELECT count(*) FROM `tables` t
		WHERE t.`store_id` = e.`store_id` AND t.`scope` = 'trpg'
	)
),
`candidate_codes` (`ord`, `code`) AS (
	VALUES
		(1, 'TRPG22'), (2, 'TRPG23'), (3, 'TRPG24'), (4, 'TRPG25'),
		(5, 'TRPG26'), (6, 'TRPG27'), (7, 'TRPG28'), (8, 'TRPG29'),
		(9, 'TRPG32'), (10, 'TRPG33'), (11, 'TRPG34'), (12, 'TRPG35'),
		(13, 'TRPG36'), (14, 'TRPG37'), (15, 'TRPG38'), (16, 'TRPG39')
),
`available_codes` AS (
	SELECT c.`code`, ROW_NUMBER() OVER (ORDER BY c.`ord`) AS `code_rn`
	FROM `candidate_codes` c
	WHERE NOT EXISTS (SELECT 1 FROM `tables` used WHERE used.`code` = c.`code`)
)
INSERT INTO `tables` (`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`, `code`, `store_id`, `create_at`, `update_at`)
SELECT
	n.`room_id`, n.`room_name`, 'fixed', 'trpg', 'active', 6, NULL,
	c.`code`,
	n.`store_id`,
	unixepoch('now') * 1000,
	unixepoch('now') * 1000
FROM `needed` n
JOIN `available_codes` c ON c.`code_rn` = n.`global_rn`;
--> statement-breakpoint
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
