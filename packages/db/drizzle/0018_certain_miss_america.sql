CREATE TABLE `dashboard_layout_presets` (
	`id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`created_by` varchar(26) NOT NULL,
	`name` varchar(255) NOT NULL,
	`card_order` json NOT NULL,
	`hidden_cards` json NOT NULL DEFAULT ('[]'),
	`grid_layout` json NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `dashboard_layout_presets_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `dashboard_layout_presets` ADD CONSTRAINT `dashboard_layout_presets_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dashboard_layout_presets` ADD CONSTRAINT `dashboard_layout_presets_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `dlp_project_id_idx` ON `dashboard_layout_presets` (`project_id`);