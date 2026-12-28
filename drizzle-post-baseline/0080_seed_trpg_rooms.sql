-- 0080: seed the default TRPG rooms confirmed by the store owner on
-- 2026-12-28: 光谷天地店 has four rooms, 街道口店 has three rooms, and the
-- owner does not differentiate them by size for now. All rooms use capacity 6
-- (the maximum TRPG session capacity) so every room can host any session.
--
-- Rows resolve the store by code so this also works on environments whose
-- stores have a different id (for example the preview stores). INSERT OR
-- IGNORE keeps the migration safe to re-run and never overwrites a room that
-- already exists with the same id.

INSERT OR IGNORE INTO `tables`
	(`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`,
	 `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-gg-1', '跑团包间 1', 'fixed', 'trpg', 'active', 6, NULL,
	'TRPG22', `id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` WHERE `code` = 'gg';
--> statement-breakpoint
INSERT OR IGNORE INTO `tables`
	(`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`,
	 `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-gg-2', '跑团包间 2', 'fixed', 'trpg', 'active', 6, NULL,
	'TRPG23', `id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` WHERE `code` = 'gg';
--> statement-breakpoint
INSERT OR IGNORE INTO `tables`
	(`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`,
	 `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-gg-3', '跑团包间 3', 'fixed', 'trpg', 'active', 6, NULL,
	'TRPG24', `id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` WHERE `code` = 'gg';
--> statement-breakpoint
INSERT OR IGNORE INTO `tables`
	(`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`,
	 `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-gg-4', '跑团包间 4', 'fixed', 'trpg', 'active', 6, NULL,
	'TRPG25', `id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` WHERE `code` = 'gg';
--> statement-breakpoint
INSERT OR IGNORE INTO `tables`
	(`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`,
	 `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-jdk-1', '跑团包间 1', 'fixed', 'trpg', 'active', 6, NULL,
	'TRPG26', `id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` WHERE `code` = 'jdk';
--> statement-breakpoint
INSERT OR IGNORE INTO `tables`
	(`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`,
	 `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-jdk-2', '跑团包间 2', 'fixed', 'trpg', 'active', 6, NULL,
	'TRPG27', `id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` WHERE `code` = 'jdk';
--> statement-breakpoint
INSERT OR IGNORE INTO `tables`
	(`id`, `name`, `type`, `scope`, `status`, `capacity`, `description`,
	 `code`, `store_id`, `create_at`, `update_at`)
SELECT
	'trpg-table-jdk-3', '跑团包间 3', 'fixed', 'trpg', 'active', 6, NULL,
	'TRPG28', `id`, unixepoch('now') * 1000, unixepoch('now') * 1000
FROM `stores` WHERE `code` = 'jdk';
