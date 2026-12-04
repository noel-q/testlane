-- N-WI-12 (Help page: the user guide, step-by-steps and videos inside Testlane, from BookStack): Testlane's own copy of the
-- Help pages tagged `testlane-help` in the Testlane book, their images and videos (bytes in S3 under `help/`), and a log of
-- each sync (HelpService). Platform-wide on purpose: every signed-in user of every org reads the same Help, so none of
-- these tables has an org or project column. Hand-authored like 0093_saved_reports.sql. New tables only: additive,
-- no data change.
CREATE TABLE `help_pages` (
	`id` varchar(26) NOT NULL,
	`bookstack_page_id` int NOT NULL,
	`chapter_name` varchar(255),
	`chapter_priority` int NOT NULL DEFAULT 0,
	`priority` int NOT NULL DEFAULT 0,
	`title` varchar(255) NOT NULL,
	`slug` varchar(255) NOT NULL,
	`kind` varchar(10) NOT NULL,
	`screens` json NOT NULL,
	`body` longtext NOT NULL,
	`bookstack_updated_at` datetime NOT NULL,
	`synced_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `help_pages_id` PRIMARY KEY(`id`),
	CONSTRAINT `help_pages_bookstack_page_id_unique` UNIQUE(`bookstack_page_id`),
	CONSTRAINT `help_pages_slug_unique` UNIQUE(`slug`)
);
--> statement-breakpoint
CREATE FULLTEXT INDEX `help_pages_search_idx` ON `help_pages` (`title`,`body`);
--> statement-breakpoint
CREATE TABLE `help_assets` (
	`id` varchar(26) NOT NULL,
	`page_id` varchar(26) NOT NULL,
	`source_type` varchar(12) NOT NULL,
	`bookstack_id` int NOT NULL,
	`name` varchar(255) NOT NULL,
	`s3_key` varchar(512) NOT NULL,
	`content_type` varchar(255) NOT NULL,
	`size_bytes` bigint NOT NULL DEFAULT 0,
	`bookstack_updated_at` datetime NOT NULL,
	`captions_bookstack_id` int,
	`captions_s3_key` varchar(512),
	`captions_updated_at` datetime,
	`synced_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `help_assets_id` PRIMARY KEY(`id`),
	CONSTRAINT `help_assets_source_unique` UNIQUE(`source_type`,`bookstack_id`)
);
--> statement-breakpoint
ALTER TABLE `help_assets` ADD CONSTRAINT `help_assets_page_id_help_pages_id_fk` FOREIGN KEY (`page_id`) REFERENCES `help_pages`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `help_assets_page_idx` ON `help_assets` (`page_id`);--> statement-breakpoint
CREATE TABLE `help_sync_log` (
	`id` varchar(26) NOT NULL,
	`started_via` varchar(12) NOT NULL,
	`started_by` varchar(26),
	`started_at` timestamp NOT NULL DEFAULT (now()),
	`finished_at` datetime,
	`outcome` varchar(20),
	`pages_added` int NOT NULL DEFAULT 0,
	`pages_updated` int NOT NULL DEFAULT 0,
	`pages_removed` int NOT NULL DEFAULT 0,
	`pages_unchanged` int NOT NULL DEFAULT 0,
	`assets_copied` int NOT NULL DEFAULT 0,
	`assets_removed` int NOT NULL DEFAULT 0,
	`message` varchar(1000),
	`warnings` json,
	CONSTRAINT `help_sync_log_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `help_sync_log` ADD CONSTRAINT `help_sync_log_started_by_users_id_fk` FOREIGN KEY (`started_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `help_sync_log_started_idx` ON `help_sync_log` (`started_at`);
