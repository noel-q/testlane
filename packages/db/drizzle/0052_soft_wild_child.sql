CREATE TABLE `case_defects` (
	`id` varchar(26) NOT NULL,
	`test_case_id` varchar(26) NOT NULL,
	`defect_id` varchar(26) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `case_defects_id` PRIMARY KEY(`id`),
	CONSTRAINT `cd_case_def_unique` UNIQUE(`test_case_id`,`defect_id`)
);
--> statement-breakpoint
ALTER TABLE `case_defects` ADD CONSTRAINT `case_defects_test_case_id_test_cases_id_fk` FOREIGN KEY (`test_case_id`) REFERENCES `test_cases`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `case_defects` ADD CONSTRAINT `case_defects_defect_id_defects_id_fk` FOREIGN KEY (`defect_id`) REFERENCES `defects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `cd_test_case_id_idx` ON `case_defects` (`test_case_id`);--> statement-breakpoint
CREATE INDEX `cd_defect_id_idx` ON `case_defects` (`defect_id`);