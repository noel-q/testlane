-- BUG-122b: durable import attempt reports for Admin → Import history.
-- Records success, partial, and full failure. Row-level detail matches the
-- client CSV export. Hybrid retention (14-day expiry AND 256 MiB stored-bytes
-- cap, oldest-first) is enforced by POST /api/import-reports/cleanup.
-- project_id CASCADE — a report for a deleted project has no remaining use.
-- actor_id SET NULL matches audit_log / bulk_jobs. import_session_id is the
-- in-memory session key (not a table), unique so finalize is idempotent.
CREATE TABLE `import_reports` (
	`id` varchar(26) NOT NULL,
	`import_session_id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`actor_id` varchar(26),
	`job_id` varchar(26),
	`outcome` enum('success','partial','failed') NOT NULL,
	`created_count` int unsigned NOT NULL DEFAULT 0,
	`error_row_count` int unsigned NOT NULL DEFAULT 0,
	`raw_error_count` int unsigned NOT NULL DEFAULT 0,
	`folder_count` int unsigned NOT NULL DEFAULT 0,
	`total_steps` int unsigned NOT NULL DEFAULT 0,
	`fallback_row_count` int unsigned NOT NULL DEFAULT 0,
	`source_row_count` int unsigned,
	`report_bytes` int unsigned NOT NULL DEFAULT 0,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `import_reports_id` PRIMARY KEY(`id`),
	CONSTRAINT `import_reports_session_unique` UNIQUE(`import_session_id`)
);
--> statement-breakpoint
CREATE TABLE `import_report_errors` (
	`id` varchar(26) NOT NULL,
	`report_id` varchar(26) NOT NULL,
	`row_number` int unsigned NOT NULL,
	`title` text,
	`folder` text,
	`external_id` text,
	`message` text NOT NULL,
	CONSTRAINT `import_report_errors_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `import_reports` ADD CONSTRAINT `import_reports_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `import_reports` ADD CONSTRAINT `import_reports_actor_id_users_id_fk` FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `import_report_errors` ADD CONSTRAINT `import_report_errors_report_id_import_reports_id_fk` FOREIGN KEY (`report_id`) REFERENCES `import_reports`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `ir_created_at_idx` ON `import_reports` (`created_at`);--> statement-breakpoint
CREATE INDEX `ir_project_id_idx` ON `import_reports` (`project_id`);--> statement-breakpoint
CREATE INDEX `ire_report_id_idx` ON `import_report_errors` (`report_id`);
