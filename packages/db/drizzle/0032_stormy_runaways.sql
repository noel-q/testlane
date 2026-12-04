ALTER TABLE `projects` ADD `defect_intake_token` varchar(64);--> statement-breakpoint
ALTER TABLE `projects` ADD CONSTRAINT `project_defect_intake_token_unique` UNIQUE(`defect_intake_token`);
