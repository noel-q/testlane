-- WI-67 (remove the unused Stalled run status): nothing writes `stalled` or `is_stalled = 1`, so no row is expected
-- to change. Any stalled value is mapped to `active` first (every reader grouped Stalled under Active), because MySQL
-- refuses to MODIFY an enum while a row holds a value it drops. Then both enums narrow and `is_stalled` and its index go.
-- Forward-only.
UPDATE `test_runs` SET `status` = 'active' WHERE `status` = 'stalled';--> statement-breakpoint
UPDATE `test_runs` SET `status_before_recycle` = 'active' WHERE `status_before_recycle` = 'stalled';--> statement-breakpoint
DROP INDEX `run_project_stalled_idx` ON `test_runs`;--> statement-breakpoint
ALTER TABLE `test_runs` MODIFY COLUMN `status` enum('active','sealed','archived') NOT NULL DEFAULT 'active';--> statement-breakpoint
ALTER TABLE `test_runs` MODIFY COLUMN `status_before_recycle` enum('active','sealed','archived');--> statement-breakpoint
ALTER TABLE `test_runs` DROP COLUMN `is_stalled`;