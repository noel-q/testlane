CREATE TABLE `api_key_projects` (
	`api_key_id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	CONSTRAINT `api_key_projects_api_key_id_project_id_pk` PRIMARY KEY(`api_key_id`,`project_id`)
);
--> statement-breakpoint
ALTER TABLE `api_keys` ADD `access` varchar(16) DEFAULT 'write' NOT NULL;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `project_limited` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `api_key_projects` ADD CONSTRAINT `api_key_projects_api_key_id_api_keys_id_fk` FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `api_key_projects` ADD CONSTRAINT `api_key_projects_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `api_key_project_project_id_idx` ON `api_key_projects` (`project_id`);