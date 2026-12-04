CREATE TABLE `automation_fields` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26) NOT NULL,
	`name` varchar(32) NOT NULL,
	`display_name` varchar(100) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `automation_fields_id` PRIMARY KEY(`id`),
	CONSTRAINT `automation_field_org_name_unique` UNIQUE(`org_id`,`name`)
);
--> statement-breakpoint
CREATE TABLE `automation_sources` (
	`id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`name` varchar(32) NOT NULL,
	`display_name` varchar(100),
	`retention_days` varchar(8),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `automation_sources_id` PRIMARY KEY(`id`),
	CONSTRAINT `automation_source_project_name_unique` UNIQUE(`project_id`,`name`)
);
--> statement-breakpoint
ALTER TABLE `test_runs` ADD `pinned_at` datetime;--> statement-breakpoint
ALTER TABLE `test_runs` ADD `pinned_by` varchar(26);--> statement-breakpoint
ALTER TABLE `automation_fields` ADD CONSTRAINT `automation_fields_org_id_organisations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `automation_sources` ADD CONSTRAINT `automation_sources_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `test_runs` ADD CONSTRAINT `test_runs_pinned_by_users_id_fk` FOREIGN KEY (`pinned_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;