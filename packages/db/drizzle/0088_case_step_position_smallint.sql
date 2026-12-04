ALTER TABLE `run_case_step_snapshots` MODIFY COLUMN `position` smallint unsigned NOT NULL;--> statement-breakpoint
ALTER TABLE `test_case_steps` MODIFY COLUMN `position` smallint unsigned NOT NULL;