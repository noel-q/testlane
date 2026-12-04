ALTER TABLE `test_cases` ADD `archived_before_recycle` boolean;--> statement-breakpoint
ALTER TABLE `test_runs` ADD `status_before_recycle` enum('active','stalled','sealed','archived');