CREATE TABLE `notifications` (
	`id` varchar(26) NOT NULL,
	`user_id` varchar(26) NOT NULL,
	`project_id` varchar(26),
	`type` enum('job_succeeded','job_failed','export_ready') NOT NULL,
	`title` varchar(255) NOT NULL,
	`bulk_job_id` varchar(26),
	`payload` json NOT NULL,
	`read_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `notifications_id` PRIMARY KEY(`id`),
	CONSTRAINT `ntf_bulk_job_unique` UNIQUE(`bulk_job_id`)
);
--> statement-breakpoint
ALTER TABLE `notifications` ADD CONSTRAINT `notifications_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `notifications` ADD CONSTRAINT `notifications_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `ntf_user_read_idx` ON `notifications` (`user_id`,`read_at`,`id`);--> statement-breakpoint
CREATE INDEX `ntf_user_created_idx` ON `notifications` (`user_id`,`created_at`);