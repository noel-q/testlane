ALTER TABLE `folders` ADD `recycled_at` datetime;--> statement-breakpoint
ALTER TABLE `folders` ADD `recycled_by` varchar(26);--> statement-breakpoint
ALTER TABLE `test_cases` ADD `recycled_at` datetime;--> statement-breakpoint
ALTER TABLE `test_cases` ADD `recycled_by` varchar(26);--> statement-breakpoint
ALTER TABLE `test_plans` ADD `recycled_at` datetime;--> statement-breakpoint
ALTER TABLE `test_plans` ADD `recycled_by` varchar(26);--> statement-breakpoint
ALTER TABLE `test_runs` ADD `recycled_at` datetime;--> statement-breakpoint
ALTER TABLE `test_runs` ADD `recycled_by` varchar(26);--> statement-breakpoint
ALTER TABLE `folders` ADD CONSTRAINT `folders_recycled_by_users_id_fk` FOREIGN KEY (`recycled_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `test_cases` ADD CONSTRAINT `test_cases_recycled_by_users_id_fk` FOREIGN KEY (`recycled_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `test_plans` ADD CONSTRAINT `test_plans_recycled_by_users_id_fk` FOREIGN KEY (`recycled_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `test_runs` ADD CONSTRAINT `test_runs_recycled_by_users_id_fk` FOREIGN KEY (`recycled_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `folder_recycled_at_idx` ON `folders` (`recycled_at`);--> statement-breakpoint
CREATE INDEX `tc_recycled_at_idx` ON `test_cases` (`recycled_at`);--> statement-breakpoint
CREATE INDEX `plan_recycled_at_idx` ON `test_plans` (`recycled_at`);--> statement-breakpoint
CREATE INDEX `run_recycled_at_idx` ON `test_runs` (`recycled_at`);