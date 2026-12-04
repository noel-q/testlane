-- Case version history (mvp-completion task-01).
-- Captures pre-edit snapshots for restore; cap of 50 per case is enforced in
-- TestCaseService. Ordering uses existing test_cases.position; archive uses
-- existing test_cases.is_archived — no new sort_index / archived_at columns.
-- Hand-authored to match the 0002-0008 convention (no drizzle-kit generate).
CREATE TABLE `case_versions` (
	`id` varchar(26) NOT NULL,
	`case_id` varchar(26) NOT NULL,
	`version_no` int NOT NULL,
	`snapshot` json NOT NULL,
	`changes` json NOT NULL,
	`created_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `case_versions_id` PRIMARY KEY(`id`),
	CONSTRAINT `cv_case_version_unique` UNIQUE(`case_id`,`version_no`)
);
--> statement-breakpoint
ALTER TABLE `case_versions` ADD CONSTRAINT `case_versions_case_id_test_cases_id_fk` FOREIGN KEY (`case_id`) REFERENCES `test_cases`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `case_versions` ADD CONSTRAINT `case_versions_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `cv_case_id_idx` ON `case_versions` (`case_id`);
