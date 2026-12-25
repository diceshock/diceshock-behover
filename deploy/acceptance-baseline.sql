-- DiceShock acceptance pure-structure baseline.
-- Kept outside drizzle/ so production/preview migration scans never include it.
-- Generated from current Drizzle schema and infrastructure through 0077
-- (including TRPG tables/triggers and auth/cleanup infrastructure).
-- No historical seed identities. D1 manages the transaction: execute this file
-- through `wrangler d1 execute ... --file deploy/acceptance-baseline.sql`
-- (do not wrap it in explicit BEGIN/COMMIT or foreign_keys PRAGMA).
-- Use only for a new acceptance database, then import seed SQL from
-- docs/miniapp-acceptance-20261219.md. Existing 0062 DBs upgrade via 0063-0077;
-- future acceptance migrations start at 0078 in the separate post-baseline dir.

CREATE TABLE `account` (
	`userId` text NOT NULL,
	`type` text NOT NULL,
	`provider` text NOT NULL,
	`providerAccountId` text NOT NULL,
	`refresh_token` text,
	`access_token` text,
	`expires_at` integer,
	`token_type` text,
	`scope` text,
	`id_token` text,
	`session_state` text, write_token TEXT,
	PRIMARY KEY(`provider`, `providerAccountId`),
	FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE account_merge_assertions (
  ok INTEGER NOT NULL CHECK (ok = 1)
);

CREATE TABLE `active_registrations` (
	`id` text PRIMARY KEY NOT NULL,
	`active_id` text NOT NULL,
	`user_id` text NOT NULL,
	`is_watching` integer,
	`create_at` integer,
	FOREIGN KEY (`active_id`) REFERENCES `actives`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `actives` (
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
	`is_system_recommended` integer,
	`create_at` integer,
	`update_at` integer, game_kind TEXT NOT NULL DEFAULT 'board', format TEXT, hidden_at INTEGER, hidden_reason TEXT,
	FOREIGN KEY (`creator_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`board_game_id`) REFERENCES `board_games_table`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `authenticator` (
	`credentialID` text NOT NULL,
	`userId` text NOT NULL,
	`providerAccountId` text NOT NULL,
	`credentialPublicKey` text NOT NULL,
	`counter` integer NOT NULL,
	`credentialDeviceType` text NOT NULL,
	`credentialBackedUp` integer NOT NULL,
	`transports` text,
	PRIMARY KEY(`userId`, `credentialID`),
	FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `board_games_table` (
	`id` text PRIMARY KEY NOT NULL,
	`sch_name` text,
	`eng_name` text,
	`gstone_id` integer,
	`gstone_rating` real,
	`category` text,
	`mode` text,
	`player_num` text,
	`best_player_num` text,
	`content` blob,
	`removeDate` integer
);

CREATE TABLE `chat_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`tool_invocations` text,
	`created_at` integer NOT NULL
);

CREATE TABLE `chat_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`title` text DEFAULT '新对话' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

CREATE TABLE `dash_search_history` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`label` text NOT NULL,
	`category_id` text NOT NULL,
	`route` text NOT NULL,
	`params` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL
);

CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`cover_image_url` text,
	`content` text,
	`store_id` text,
	`is_published` integer,
	`create_at` integer,
	`update_at` integer,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `leaderboard_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`store_id` text,
	`category` text NOT NULL,
	`period` text NOT NULL,
	`snapshot_date` text NOT NULL,
	`data` text,
	`computed_at` integer,
	`created_at` integer,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `mahjong_matches` (
	`id` text PRIMARY KEY NOT NULL,
	`table_id` text,
	`store_id` text,
	`match_type` text,
	`gsz_record_id` integer,
	`mode` text NOT NULL,
	`format` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer NOT NULL,
	`termination_reason` text NOT NULL,
	`players` text,
	`round_history` text,
	`config` text,
	`gsz_synced` integer DEFAULT false NOT NULL,
	`gsz_error` text,
	`gsz_synced_at` integer,
	`created_at` integer,
	FOREIGN KEY (`table_id`) REFERENCES `tables`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `mahjong_registrations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`phone` text NOT NULL,
	`gsz_id` integer,
	`gsz_name` text,
	`gsz_synced` integer DEFAULT false NOT NULL,
	`gsz_error` text,
	`gsz_synced_at` integer,
	`registered_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE oauth_cleanup_jobs (
  id TEXT PRIMARY KEY,
  account_write_token TEXT,
  account_user_id TEXT,
  account_provider TEXT,
  account_provider_id TEXT,
  claim_write_token TEXT,
  claim_unionid TEXT,
  claim_user_id TEXT,
  created_user_id TEXT,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
, next_attempt_at INTEGER NOT NULL DEFAULT 0);

CREATE TABLE oauth_cleanup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor_created_at INTEGER NOT NULL DEFAULT 0,
  cursor_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE `order_pause_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`occupancy_id` text NOT NULL,
	`paused_at` integer NOT NULL,
	`resumed_at` integer,
	`pause_reason` text DEFAULT 'manual',
	FOREIGN KEY (`occupancy_id`) REFERENCES `table_occupancy`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `preference_push_log` (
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

CREATE TABLE `pricing_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`store_id` text,
	`data` text,
	`status` text NOT NULL,
	`created_at` integer,
	`published_at` integer,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE qr_login_sessions (
  id TEXT PRIMARY KEY,
  creator_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  user_id TEXT,
  confirm_token TEXT,
  expires_at INTEGER NOT NULL,
  create_at INTEGER NOT NULL
, auth_version INTEGER);

CREATE TABLE `session` (
	`sessionToken` text PRIMARY KEY NOT NULL,
	`userId` text NOT NULL,
	`expires` integer NOT NULL, auth_version INTEGER NOT NULL DEFAULT 0,
	FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE sms_codes (
  phone TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER
);

CREATE TABLE `store_inventory` (
	`id` text PRIMARY KEY NOT NULL,
	`store_id` text,
	`board_game_id` text,
	`quantity` integer DEFAULT 0,
	`status` text DEFAULT 'available',
	`notes` text,
	`created_at` integer,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`board_game_id`) REFERENCES `board_games_table`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `stores` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text,
	`name` text NOT NULL,
	`address` text,
	`is_active` integer DEFAULT 1,
	`created_at` integer
);

CREATE TABLE `table_occupancy` (
	`id` text PRIMARY KEY NOT NULL,
	`table_id` text NOT NULL,
	`user_id` text,
	`temp_id` text,
	`seats` integer NOT NULL,
	`status` text NOT NULL,
	`start_at` integer NOT NULL,
	`end_at` integer,
	`settled_at` integer,
	`pricing_snapshot_id` text,
	`final_price` integer,
	`final_points` integer,
	`settled_price` integer,
	`settled_points` integer,
	`note` text,
	FOREIGN KEY (`table_id`) REFERENCES `tables`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `tables` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`scope` text NOT NULL,
	`status` text NOT NULL,
	`capacity` integer NOT NULL,
	`description` text,
	`code` text NOT NULL,
	`store_id` text,
	`create_at` integer,
	`update_at` integer,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `temp_identities` (
	`id` text PRIMARY KEY NOT NULL,
	`nickname` text,
	`totp_secret` text,
	`created_at` integer
);

CREATE TABLE trpg_access (
 user_id TEXT NOT NULL REFERENCES "user"(id), store_id TEXT NOT NULL REFERENCES stores(id),
 staff INTEGER NOT NULL DEFAULT 0 CHECK (staff IN (0,1)), host INTEGER NOT NULL DEFAULT 0 CHECK (host IN (0,1)),
 PRIMARY KEY (user_id,store_id)
);

CREATE TABLE trpg_mail (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id),
  kind TEXT NOT NULL CHECK(kind IN ('suggestion','wish')), message TEXT NOT NULL,
  reply TEXT, replied_by TEXT REFERENCES user(id), created_at INTEGER NOT NULL,
  replied_at INTEGER, request_id TEXT NOT NULL, UNIQUE(user_id,request_id)
);

CREATE TABLE "trpg_registrations" (
 id TEXT PRIMARY KEY NOT NULL,
 session_id TEXT NOT NULL REFERENCES "trpg_sessions"(id),
 user_id TEXT NOT NULL REFERENCES "user"(id),
 status TEXT NOT NULL CHECK (status IN ('interested','pending','confirmed','rejected','withdrawn')),
 reason TEXT, reviewed_by TEXT REFERENCES "user"(id), reviewed_at INTEGER,
 created_at INTEGER NOT NULL
);

CREATE TABLE trpg_rewards (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  cover TEXT NOT NULL DEFAULT '', points INTEGER NOT NULL CHECK(points>0),
  stock INTEGER NOT NULL CHECK(stock>=0), active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
);

CREATE TABLE "trpg_sessions" (
 id TEXT PRIMARY KEY NOT NULL,
 store_id TEXT REFERENCES stores(id),
 host_id TEXT NOT NULL REFERENCES "user"(id),
 table_id TEXT REFERENCES tables(id),
 title TEXT NOT NULL, description TEXT NOT NULL,
 module_name TEXT NOT NULL, game_system TEXT NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('pending','returned','published','cancelled','completed')),
 starts_at INTEGER, deadline INTEGER, priority_until INTEGER,
 duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 1 AND 1440),
 session_type TEXT NOT NULL DEFAULT 'commercial' CHECK (session_type IN ('commercial','club','test')),
 fee_cents INTEGER NOT NULL CHECK (fee_cents BETWEEN 0 AND 999999),
 capacity INTEGER NOT NULL, minimum INTEGER NOT NULL,
 time_hint TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
 revision INTEGER NOT NULL DEFAULT 1, reason TEXT, changed_by TEXT REFERENCES "user"(id),
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 CONSTRAINT trpg_capacity CHECK (minimum >= 1 AND minimum <= capacity AND capacity <= 6),
 CHECK (table_id IS NULL OR store_id IS NOT NULL),
 CHECK ((starts_at IS NULL AND deadline IS NULL) OR
 (starts_at IS NOT NULL AND deadline IS NOT NULL AND deadline <= starts_at))
);

CREATE TABLE trpg_vouchers (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id),
  reward_id TEXT NOT NULL REFERENCES trpg_rewards(id), title TEXT NOT NULL,
  points INTEGER NOT NULL CHECK(points>0), request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, used_at INTEGER, used_by TEXT REFERENCES user(id),
  used_store_id TEXT REFERENCES stores(id), UNIQUE(user_id,request_id)
);

CREATE TABLE `user` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text,
	`email` text,
	`emailVerified` integer,
	`image` text,
	`role` text DEFAULT 'customer' NOT NULL,
	`disabled` integer DEFAULT false NOT NULL
, auth_version INTEGER NOT NULL DEFAULT 0);

CREATE TABLE `user_badges` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`badge_type` text NOT NULL,
	`badge_rank` integer NOT NULL,
	`category` text NOT NULL,
	`period_label` text NOT NULL,
	`title` text NOT NULL,
	`awarded_at` integer NOT NULL,
	`created_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `user_business_card` (
	`id` text PRIMARY KEY NOT NULL,
	`share_phone` integer,
	`wechat` text,
	`qq` text,
	`custom_content` text,
	`create_at` integer,
	`update_at` integer,
	FOREIGN KEY (`id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `user_credentials` (
  `user_id` TEXT PRIMARY KEY NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `password_hash` TEXT NOT NULL,
  `algorithm` TEXT NOT NULL DEFAULT 'PBKDF2-SHA256',
  `salt` TEXT NOT NULL,
  `iterations` INTEGER NOT NULL DEFAULT 600000,
  `created_at` INTEGER NOT NULL,
  `updated_at` INTEGER NOT NULL
);

CREATE TABLE `user_info` (
	`id` text PRIMARY KEY NOT NULL,
	`uid` text NOT NULL,
	`create_at` integer,
	`nickname` text NOT NULL,
	`phone` text,
	`points` integer,
	`avatar_url` text,
	`meta` text,
	`preferred_store_id` text,
	`preferred_locale` text,
	`preferred_theme` text,
	FOREIGN KEY (`id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`preferred_store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `user_membership_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`plan_type` text NOT NULL,
	`amount` integer,
	`points` integer,
	`note` text,
	`order_id` text,
	`start_date` integer NOT NULL,
	`end_date` integer,
	`create_at` integer,
	`update_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE user_notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE, type TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT, read_at INTEGER, create_at INTEGER NOT NULL);

CREATE TABLE `user_preferences` (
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

CREATE TABLE `verificationToken` (
	`identifier` text NOT NULL,
	`token` text NOT NULL,
	`expires` integer NOT NULL,
	PRIMARY KEY(`identifier`, `token`)
);

CREATE TABLE `wechat_conversations` (
	`id` text PRIMARY KEY NOT NULL,
	`open_id` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`metadata` text,
	`created_at` integer NOT NULL
);

CREATE TABLE `wechat_menu_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`store_id` text,
	`data` text,
	`status` text NOT NULL,
	`created_at` integer,
	`published_at` integer,
	FOREIGN KEY (`store_id`) REFERENCES `stores`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE wechat_unionid_claims (
  unionid TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
, write_token TEXT);

CREATE UNIQUE INDEX `authenticator_credentialID_unique` ON `authenticator` (`credentialID`);

CREATE INDEX idx_active_registrations_user
  ON active_registrations(user_id);

CREATE INDEX idx_actives_date_time
  ON actives(date, time, id);

CREATE INDEX `idx_actives_store_id` ON `actives` (`store_id`);

CREATE INDEX `idx_chat_messages_session_id` ON `chat_messages` (`session_id`);

CREATE INDEX `idx_chat_sessions_updated_at` ON `chat_sessions` (`updated_at`);

CREATE INDEX `idx_chat_sessions_user_id` ON `chat_sessions` (`user_id`);

CREATE INDEX `idx_dash_search_history_user_id` ON `dash_search_history` (`user_id`);

CREATE INDEX `idx_events_store_id` ON `events` (`store_id`);

CREATE INDEX `idx_leaderboard_snapshots_store_id` ON `leaderboard_snapshots` (`store_id`);

CREATE INDEX `idx_mahjong_matches_store_id` ON `mahjong_matches` (`store_id`);

CREATE INDEX idx_oauth_cleanup_jobs_created_at
  ON oauth_cleanup_jobs(created_at);

CREATE INDEX idx_oauth_cleanup_jobs_next_attempt
  ON oauth_cleanup_jobs(next_attempt_at, created_at);

CREATE INDEX `idx_pricing_snapshots_store_id` ON `pricing_snapshots` (`store_id`);

CREATE INDEX `idx_push_log_user_date` ON `preference_push_log` (`user_id`,`push_date`);

CREATE INDEX idx_qr_login_sessions_expires
  ON qr_login_sessions(expires_at);

CREATE INDEX `idx_store_inventory_board_game_id` ON `store_inventory` (`board_game_id`);

CREATE INDEX `idx_store_inventory_store_id` ON `store_inventory` (`store_id`);

CREATE INDEX `idx_tables_store_id` ON `tables` (`store_id`);

CREATE INDEX idx_user_notifications_user ON user_notifications(user_id, create_at);

CREATE INDEX `idx_user_preferences_user_id` ON `user_preferences` (`user_id`);

CREATE INDEX `idx_wechat_conversations_created_at` ON `wechat_conversations` (`created_at`);

CREATE INDEX `idx_wechat_conversations_open_id` ON `wechat_conversations` (`open_id`);

CREATE INDEX `idx_wechat_menu_snapshots_store_id` ON `wechat_menu_snapshots` (`store_id`);

CREATE INDEX idx_wechat_unionid_claims_user
  ON wechat_unionid_claims(user_id);

CREATE UNIQUE INDEX `mahjong_registrations_user_id_unique` ON `mahjong_registrations` (`user_id`);

CREATE UNIQUE INDEX `stores_code_unique` ON `stores` (`code`);

CREATE INDEX trpg_mail_created ON trpg_mail(created_at,id);

CREATE UNIQUE INDEX trpg_registration_active ON trpg_registrations(session_id,user_id)
 WHERE status IN ('interested','pending','confirmed');

CREATE INDEX trpg_registrations_user ON trpg_registrations(user_id,created_at);

CREATE INDEX trpg_sessions_host_schedule ON trpg_sessions(host_id,status,starts_at);

CREATE INDEX trpg_sessions_store_schedule ON trpg_sessions(store_id,status,starts_at);

CREATE INDEX trpg_vouchers_user ON trpg_vouchers(user_id,created_at,id);

CREATE UNIQUE INDEX uq_active_registrations_active_user
  ON active_registrations(active_id, user_id);

CREATE UNIQUE INDEX uq_store_inventory_store_game
  ON store_inventory(store_id, board_game_id);

CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`);

CREATE TRIGGER trpg_voucher_debit BEFORE INSERT ON trpg_vouchers BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM trpg_rewards WHERE id=NEW.reward_id AND active=1 AND stock>0 AND points=NEW.points)
    THEN RAISE(ABORT,'Reward unavailable') END;
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM user_info i JOIN user u ON u.id=i.id WHERE i.id=NEW.user_id AND i.phone IS NOT NULL AND u.disabled=0 AND coalesce(i.points,0)>=NEW.points)
    THEN RAISE(ABORT,'Insufficient points') END;
END;

CREATE TRIGGER trpg_voucher_ledger AFTER INSERT ON trpg_vouchers BEGIN
  UPDATE user_info SET points=points-NEW.points WHERE id=NEW.user_id;
  UPDATE trpg_rewards SET stock=stock-1,revision=revision+1 WHERE id=NEW.reward_id;
  INSERT INTO user_membership_plans(id,user_id,plan_type,amount,points,note,start_date,create_at,update_at)
    VALUES ('reward:'||NEW.id,NEW.user_id,'stored_value',0,-NEW.points,'积分兑换：'||NEW.title,NEW.created_at,NEW.created_at,NEW.created_at);
END;

INSERT OR IGNORE INTO oauth_cleanup_state(id,cursor_created_at,cursor_id) VALUES (1,0,'');

