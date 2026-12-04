CREATE TABLE `email_change_requests` (
	`id` varchar(26) NOT NULL,
	`user_id` varchar(26) NOT NULL,
	`new_email` varchar(255) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`expires_at` datetime NOT NULL,
	`used_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `email_change_requests_id` PRIMARY KEY(`id`),
	CONSTRAINT `email_change_requests_token_hash_unique` UNIQUE(`token_hash`)
);
--> statement-breakpoint
ALTER TABLE `email_change_requests` ADD CONSTRAINT `email_change_requests_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `email_change_requests_user_idx` ON `email_change_requests` (`user_id`);