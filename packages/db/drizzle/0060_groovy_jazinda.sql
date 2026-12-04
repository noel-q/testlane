ALTER TABLE `run_execution_comments` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `run_execution_comments` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `run_execution_comments` ADD CONSTRAINT `rec_case_external_unique` UNIQUE(`test_run_case_id`,`external_source`,`external_id`);
