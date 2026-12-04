CREATE TABLE `mail_settings` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26) NOT NULL,
	`host` varchar(255),
	`port` int unsigned,
	`encryption` enum('none','tls','starttls'),
	`from_address` varchar(320),
	`reply_to` varchar(320),
	`enabled` boolean NOT NULL DEFAULT false,
	`password_ciphertext` text,
	`smtp_user` varchar(320),
	`updated_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `mail_settings_id` PRIMARY KEY(`id`),
	CONSTRAINT `mail_settings_org_unique` UNIQUE(`org_id`)
);
--> statement-breakpoint
ALTER TABLE `mail_settings` ADD CONSTRAINT `mail_settings_org_id_organisations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `mail_settings` ADD CONSTRAINT `mail_settings_updated_by_users_id_fk` FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;