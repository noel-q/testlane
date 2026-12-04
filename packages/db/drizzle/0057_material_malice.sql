ALTER TABLE `case_comments` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `case_comments` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `folders` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `folders` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `projects` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `projects` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `projects` ADD `created_by_import` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `test_cases` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `test_cases` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `test_plans` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `test_plans` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `test_runs` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `test_runs` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `case_comments` ADD CONSTRAINT `cc_case_external_unique` UNIQUE(`test_case_id`,`external_source`,`external_id`);--> statement-breakpoint
ALTER TABLE `folders` ADD CONSTRAINT `folder_project_external_unique` UNIQUE(`project_id`,`external_source`,`external_id`);--> statement-breakpoint
ALTER TABLE `projects` ADD CONSTRAINT `project_org_external_unique` UNIQUE(`org_id`,`external_source`,`external_id`);--> statement-breakpoint
ALTER TABLE `test_cases` ADD CONSTRAINT `tc_project_external_unique` UNIQUE(`project_id`,`external_source`,`external_id`);--> statement-breakpoint
ALTER TABLE `test_plans` ADD CONSTRAINT `plan_project_external_unique` UNIQUE(`project_id`,`external_source`,`external_id`);--> statement-breakpoint
ALTER TABLE `test_runs` ADD CONSTRAINT `run_project_external_unique` UNIQUE(`project_id`,`external_source`,`external_id`);
