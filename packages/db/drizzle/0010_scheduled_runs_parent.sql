-- Scheduled runs + re-run lineage (mvp-completion task-02).
-- Archive continues to use test_runs.status='archived' (no archived_at column).
-- Hand-authored to match the 0002-0009 convention (no drizzle-kit generate).
ALTER TABLE `test_runs` ADD `parent_run_id` varchar(26);--> statement-breakpoint
CREATE INDEX `run_parent_run_idx` ON `test_runs` (`parent_run_id`);--> statement-breakpoint
ALTER TABLE `test_runs` ADD CONSTRAINT `test_runs_parent_run_id_test_runs_id_fk` FOREIGN KEY (`parent_run_id`) REFERENCES `test_runs`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE TABLE `scheduled_runs` (
	`id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`test_plan_id` varchar(26),
	`name` varchar(500) NOT NULL,
	`cadence` enum('once','daily','weekly','monthly') NOT NULL,
	`next_fire_at` datetime NOT NULL,
	`last_fired_at` datetime,
	`default_assignee` varchar(26),
	`active` boolean NOT NULL DEFAULT true,
	`spawned_run_ids` json,
	`created_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `scheduled_runs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `scheduled_runs` ADD CONSTRAINT `scheduled_runs_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `scheduled_runs` ADD CONSTRAINT `scheduled_runs_test_plan_id_test_plans_id_fk` FOREIGN KEY (`test_plan_id`) REFERENCES `test_plans`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `scheduled_runs` ADD CONSTRAINT `scheduled_runs_default_assignee_users_id_fk` FOREIGN KEY (`default_assignee`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `scheduled_runs` ADD CONSTRAINT `scheduled_runs_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `sched_project_id_idx` ON `scheduled_runs` (`project_id`);--> statement-breakpoint
CREATE INDEX `sched_project_next_fire_idx` ON `scheduled_runs` (`project_id`,`next_fire_at`);
