ALTER TABLE `jira_integrations` MODIFY COLUMN `jira_email` varchar(320);--> statement-breakpoint
ALTER TABLE `jira_integrations` ADD `auth_method` enum('api_token','oauth') DEFAULT 'api_token' NOT NULL;--> statement-breakpoint
ALTER TABLE `jira_integrations` ADD `api_token_scoped` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `jira_integrations` ADD `jira_cloud_id` varchar(64);--> statement-breakpoint
ALTER TABLE `jira_integrations` ADD `oauth_client_id` varchar(255);--> statement-breakpoint
ALTER TABLE `jira_integrations` ADD `oauth_client_secret_ciphertext` text;