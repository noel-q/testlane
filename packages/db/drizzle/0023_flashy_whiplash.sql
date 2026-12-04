CREATE TABLE `email_messages` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26),
	`to_address` varchar(320) NOT NULL,
	`from_address` varchar(320) NOT NULL,
	`reply_to` varchar(320),
	`subject` varchar(998) NOT NULL,
	`body_text` text NOT NULL,
	`body_html` text,
	`template_key` varchar(100) NOT NULL,
	`related_entity_type` varchar(50),
	`related_entity_id` varchar(26),
	`status` enum('queued','sending','sent','failed','suppressed') NOT NULL DEFAULT 'queued',
	`attempts` int unsigned NOT NULL DEFAULT 0,
	`last_error` text,
	`message_id` varchar(255),
	`locked_at` datetime,
	`locked_by` varchar(64),
	`sent_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `email_messages_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `email_suppressions` (
	`id` varchar(26) NOT NULL,
	`email` varchar(320) NOT NULL,
	`reason` enum('hard_bounce','complaint','manual') NOT NULL,
	`notes` varchar(500),
	`created_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `email_suppressions_id` PRIMARY KEY(`id`),
	CONSTRAINT `email_suppressions_email_unique` UNIQUE(`email`)
);
--> statement-breakpoint
ALTER TABLE `email_messages` ADD CONSTRAINT `email_messages_org_id_organisations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `email_suppressions` ADD CONSTRAINT `email_suppressions_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `em_status_id_idx` ON `email_messages` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `em_status_locked_at_idx` ON `email_messages` (`status`,`locked_at`);--> statement-breakpoint
CREATE INDEX `em_to_address_idx` ON `email_messages` (`to_address`);--> statement-breakpoint
CREATE INDEX `em_related_idx` ON `email_messages` (`related_entity_type`,`related_entity_id`);