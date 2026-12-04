-- N-WI-9 (Reports: save reports on the server; stakeholder request 2): a saved Reports view (scope, range, Compare)
-- kept on the server instead of the browser. Private to its creator unless `is_shared`; only the creator or a
-- Project Administrator and above may change or delete one (SavedReportService). Hand-authored like
-- 0013_report_shares.sql. New table only: additive, no data change.
CREATE TABLE `saved_reports` (
	`id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`name` varchar(255) NOT NULL,
	`scope_type` varchar(20) NOT NULL,
	`scope_id` varchar(26),
	`range_runs` int NOT NULL DEFAULT 6,
	`compare` boolean NOT NULL DEFAULT false,
	`is_shared` boolean NOT NULL DEFAULT false,
	`created_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `saved_reports_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `saved_reports` ADD CONSTRAINT `saved_reports_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `saved_reports` ADD CONSTRAINT `saved_reports_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `saved_reports_project_shared_idx` ON `saved_reports` (`project_id`,`is_shared`);--> statement-breakpoint
CREATE INDEX `saved_reports_project_creator_idx` ON `saved_reports` (`project_id`,`created_by`);
