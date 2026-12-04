ALTER TABLE `test_cases` ADD `template` enum('steps','text') DEFAULT 'steps' NOT NULL;--> statement-breakpoint
ALTER TABLE `test_cases` ADD `steps_text` text;--> statement-breakpoint
ALTER TABLE `test_cases` ADD `expected_result_text` text;--> statement-breakpoint
ALTER TABLE `test_run_cases` ADD `snapshot_template` enum('steps','text') DEFAULT 'steps' NOT NULL;--> statement-breakpoint
ALTER TABLE `test_run_cases` ADD `snapshot_steps_text` text;--> statement-breakpoint
ALTER TABLE `test_run_cases` ADD `snapshot_expected_result_text` text;