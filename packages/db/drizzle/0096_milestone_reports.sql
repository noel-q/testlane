-- PRJA-4345 (milestone report generation): one row per generated milestone report (its milestone, runs, options,
-- state, progress and file), and a `milestone_report` job type on `bulk_jobs` to render it in the background. The row
-- keeps the report's state; the job only runs it (`bulk_job_id` has no FK: finished jobs are purged after 14 days).
-- Files live 7 days (`expires_at`), rows 90 days (the `milestone-reports.cleanup` scheduler job). Hand-checked after
-- drizzle-kit generate, like 0093_saved_reports.sql. Forward-only and additive: the job_type ENUM keeps every
-- existing value in schema order and appends one, so existing rows are untouched.
CREATE TABLE `milestone_reports` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`milestone_id` varchar(26),
	`milestone_ref` varchar(20) NOT NULL,
	`milestone_title` varchar(255) NOT NULL,
	`actor_id` varchar(26),
	`bulk_job_id` varchar(26),
	`format` enum('pdf','docx','xlsx','csv','html') NOT NULL,
	`status` enum('queued','running','succeeded','failed','cancelled') NOT NULL DEFAULT 'queued',
	`config` json NOT NULL,
	`run_count` int unsigned NOT NULL DEFAULT 0,
	`processed` int unsigned NOT NULL DEFAULT 0,
	`total` int unsigned NOT NULL DEFAULT 0,
	`object_key` varchar(512),
	`file_name` varchar(255) NOT NULL,
	`content_type` varchar(100),
	`byte_size` bigint unsigned,
	`error` varchar(500),
	`cancel_requested_at` datetime,
	`cancel_requested_by` varchar(26),
	`started_at` datetime,
	`finished_at` datetime,
	`expires_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `milestone_reports_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `bulk_jobs` MODIFY COLUMN `job_type` enum('run_create','run_duplicate','plan_set_cases','import_rollback','import_run','bulk_cases','bulk_add_to_run','project_delete','run_purge','automation_ingest','project_clone','milestone_report') NOT NULL;--> statement-breakpoint
ALTER TABLE `milestone_reports` ADD CONSTRAINT `milestone_reports_org_id_organisations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `milestone_reports` ADD CONSTRAINT `milestone_reports_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `milestone_reports` ADD CONSTRAINT `milestone_reports_milestone_id_milestones_id_fk` FOREIGN KEY (`milestone_id`) REFERENCES `milestones`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `milestone_reports` ADD CONSTRAINT `milestone_reports_actor_id_users_id_fk` FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `milestone_reports` ADD CONSTRAINT `milestone_reports_cancel_requested_by_users_id_fk` FOREIGN KEY (`cancel_requested_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `mr_project_created_idx` ON `milestone_reports` (`project_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `mr_actor_project_status_idx` ON `milestone_reports` (`actor_id`,`project_id`,`status`);--> statement-breakpoint
CREATE INDEX `mr_status_expires_idx` ON `milestone_reports` (`status`,`expires_at`);
