-- BUG-107 / BUG-123 / BUG-126: async bulk-job queue (run/plan creation,
-- import rollback, background import). Mirrors email_messages claim/lease
-- shape. project_id CASCADE — a job for a deleted project has no work left.
-- actor_id SET NULL matches audit_log. ready=0 holds import_run until chunks
-- are staged. progress_payload is shared and nullable.
CREATE TABLE `bulk_jobs` (
	`id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`actor_id` varchar(26),
	`job_type` enum('run_create','run_duplicate','plan_set_cases','import_rollback','import_run') NOT NULL,
	`payload` json NOT NULL,
	`progress_payload` json,
	`status` enum('queued','running','succeeded','failed') NOT NULL DEFAULT 'queued',
	`ready` boolean NOT NULL DEFAULT true,
	`result_entity_id` varchar(26),
	`attempts` int unsigned NOT NULL DEFAULT 0,
	`last_error` text,
	`locked_at` datetime,
	`locked_by` varchar(64),
	`started_at` datetime,
	`finished_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `bulk_jobs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `bulk_job_chunks` (
	`id` varchar(26) NOT NULL,
	`job_id` varchar(26) NOT NULL,
	`chunk_index` int unsigned NOT NULL,
	`payload` json NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `bulk_job_chunks_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `bulk_jobs` ADD CONSTRAINT `bulk_jobs_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `bulk_jobs` ADD CONSTRAINT `bulk_jobs_actor_id_users_id_fk` FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `bulk_job_chunks` ADD CONSTRAINT `bulk_job_chunks_job_id_bulk_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `bulk_jobs`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `bj_status_id_idx` ON `bulk_jobs` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `bj_status_locked_at_idx` ON `bulk_jobs` (`status`,`locked_at`);--> statement-breakpoint
CREATE INDEX `bj_actor_id_idx` ON `bulk_jobs` (`actor_id`,`id`);--> statement-breakpoint
CREATE INDEX `bj_project_id_idx` ON `bulk_jobs` (`project_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `bjc_job_chunk_unique` ON `bulk_job_chunks` (`job_id`,`chunk_index`);
