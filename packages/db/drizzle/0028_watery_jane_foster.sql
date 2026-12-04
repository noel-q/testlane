ALTER TABLE `email_messages` ADD `bounced_at` datetime;--> statement-breakpoint
ALTER TABLE `email_messages` ADD `bounce_type` enum('hard_bounce','soft_bounce','complaint');--> statement-breakpoint
CREATE INDEX `em_message_id_idx` ON `email_messages` (`message_id`);