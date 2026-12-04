ALTER TABLE `api_keys` ADD `user_id` varchar(26) NOT NULL;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `token_hash` char(64) NOT NULL;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `token_prefix` varchar(16) NOT NULL;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `expires_at` datetime;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `revoked_at` datetime;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `revoked_by` varchar(26);--> statement-breakpoint
ALTER TABLE `api_keys` ADD `last_used_at` datetime;--> statement-breakpoint
ALTER TABLE `api_keys` ADD CONSTRAINT `api_keys_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `api_keys` ADD CONSTRAINT `api_keys_revoked_by_users_id_fk` FOREIGN KEY (`revoked_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `api_key_user_id_idx` ON `api_keys` (`user_id`);--> statement-breakpoint
ALTER TABLE `api_keys` DROP COLUMN `key_masked`;--> statement-breakpoint
ALTER TABLE `api_keys` DROP COLUMN `project`;--> statement-breakpoint
ALTER TABLE `api_keys` DROP COLUMN `permissions`;--> statement-breakpoint
ALTER TABLE `api_keys` DROP COLUMN `expiration`;