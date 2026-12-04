CREATE TABLE `jira_integration_project_scopes` (
	`id` varchar(26) NOT NULL,
	`jira_integration_id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`enabled_for_defects` boolean NOT NULL DEFAULT false,
	`enabled_for_requirements` boolean NOT NULL DEFAULT false,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `jira_integration_project_scopes_id` PRIMARY KEY(`id`),
	CONSTRAINT `jira_scope_int_proj_unique` UNIQUE(`jira_integration_id`,`project_id`)
);
--> statement-breakpoint
CREATE TABLE `jira_integrations` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26) NOT NULL,
	`name` varchar(200) NOT NULL,
	`active` boolean NOT NULL DEFAULT true,
	`read_only` boolean NOT NULL DEFAULT false,
	`jira_site_url` varchar(500) NOT NULL,
	`jira_email` varchar(320) NOT NULL,
	`api_token_ciphertext` text,
	`updated_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `jira_integrations_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `jira_integration_project_scopes` ADD CONSTRAINT `jira_scope_integration_fk` FOREIGN KEY (`jira_integration_id`) REFERENCES `jira_integrations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `jira_integration_project_scopes` ADD CONSTRAINT `jira_integration_project_scopes_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `jira_integrations` ADD CONSTRAINT `jira_integrations_org_id_organisations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `jira_integrations` ADD CONSTRAINT `jira_integrations_updated_by_users_id_fk` FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `jira_scope_integration_id_idx` ON `jira_integration_project_scopes` (`jira_integration_id`);--> statement-breakpoint
CREATE INDEX `jira_scope_project_id_idx` ON `jira_integration_project_scopes` (`project_id`);--> statement-breakpoint
CREATE INDEX `jira_int_org_id_idx` ON `jira_integrations` (`org_id`);