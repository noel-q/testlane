-- Dashboard layouts + project settings JSON (mvp-completion task-03).
-- saved_filters already exists (0000); this migration only adds what is new.
-- Hand-authored to match the 0002-0010 convention (no drizzle-kit generate).
ALTER TABLE `projects` ADD `settings` json;--> statement-breakpoint
CREATE TABLE `dashboard_layouts` (
	`id` varchar(26) NOT NULL,
	`user_id` varchar(26) NOT NULL,
	`project_id` varchar(26),
	`card_order` json NOT NULL,
	`hidden_cards` json NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `dashboard_layouts_id` PRIMARY KEY(`id`),
	CONSTRAINT `dl_user_project_unique` UNIQUE(`user_id`,`project_id`)
);
--> statement-breakpoint
ALTER TABLE `dashboard_layouts` ADD CONSTRAINT `dashboard_layouts_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dashboard_layouts` ADD CONSTRAINT `dashboard_layouts_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `dl_user_id_idx` ON `dashboard_layouts` (`user_id`);
