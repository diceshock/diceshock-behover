-- 0081: make the store board-game inventory mode explicit.
--
-- shared  = the store has never configured per-store inventory and keeps using
--           the shared web board-game library.
-- managed = the store owns its stock list. An empty list means "out of stock",
--           not "use the shared library". Only an explicit mode change can
--           switch a managed store back to shared.
--
-- Stores that already have inventory rows start as managed; every other store
-- starts as shared (the production-compatible default from 0079/0080).

ALTER TABLE `stores` ADD COLUMN `inventory_mode` TEXT NOT NULL DEFAULT 'shared' CHECK (`inventory_mode` IN ('shared','managed'));
--> statement-breakpoint
UPDATE `stores` SET `inventory_mode` = 'managed'
WHERE EXISTS (SELECT 1 FROM `store_inventory` si WHERE si.`store_id` = `stores`.`id`);
