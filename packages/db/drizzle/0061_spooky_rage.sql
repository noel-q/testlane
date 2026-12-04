CREATE TABLE `milestones` (
	`id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`title` varchar(500) NOT NULL,
	`description` text,
	`due_date` date,
	`external_source` varchar(32),
	`external_id` varchar(64),
	`created_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `milestones_id` PRIMARY KEY(`id`),
	CONSTRAINT `ms_project_external_unique` UNIQUE(`project_id`,`external_source`,`external_id`)
);
--> statement-breakpoint
ALTER TABLE `test_runs` ADD `milestone_id` varchar(26);--> statement-breakpoint
ALTER TABLE `milestones` ADD CONSTRAINT `milestones_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `milestones` ADD CONSTRAINT `milestones_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `ms_project_id_idx` ON `milestones` (`project_id`);--> statement-breakpoint
CREATE INDEX `ms_project_due_idx` ON `milestones` (`project_id`,`due_date`);--> statement-breakpoint
ALTER TABLE `test_runs` ADD CONSTRAINT `test_runs_milestone_id_milestones_id_fk` FOREIGN KEY (`milestone_id`) REFERENCES `milestones`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `run_project_milestone_idx` ON `test_runs` (`project_id`,`milestone_id`);