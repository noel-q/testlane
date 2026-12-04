ALTER TABLE `defects` ADD `source` enum('local','jira') DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `defects` ADD `external_summary` varchar(500);--> statement-breakpoint
ALTER TABLE `defects` ADD `external_status` varchar(100);--> statement-breakpoint
ALTER TABLE `defects` ADD `last_synced_at` datetime;--> statement-breakpoint
ALTER TABLE `requirements` ADD `source` enum('local','jira') DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `requirements` ADD `external_key` varchar(100);--> statement-breakpoint
ALTER TABLE `requirements` ADD `external_url` varchar(500);--> statement-breakpoint
ALTER TABLE `requirements` ADD `external_summary` varchar(500);--> statement-breakpoint
ALTER TABLE `requirements` ADD `external_status` varchar(100);--> statement-breakpoint
ALTER TABLE `requirements` ADD `last_synced_at` datetime;