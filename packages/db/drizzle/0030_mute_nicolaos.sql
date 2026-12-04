ALTER TABLE `email_messages` ADD `reply_token` varchar(64);--> statement-breakpoint
ALTER TABLE `email_messages` ADD CONSTRAINT `em_reply_token_unique` UNIQUE(`reply_token`);
