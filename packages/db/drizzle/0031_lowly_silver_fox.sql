CREATE TABLE `email_replies` (
	`id` varchar(26) NOT NULL,
	`email_message_id` varchar(26) NOT NULL,
	`from_address` varchar(320) NOT NULL,
	`subject` varchar(998) NOT NULL,
	`body_text` text NOT NULL,
	`received_at` datetime NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `email_replies_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `email_replies` ADD CONSTRAINT `email_replies_email_message_id_email_messages_id_fk` FOREIGN KEY (`email_message_id`) REFERENCES `email_messages`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `er_email_message_id_idx` ON `email_replies` (`email_message_id`);--> statement-breakpoint
CREATE INDEX `er_received_at_idx` ON `email_replies` (`received_at`);