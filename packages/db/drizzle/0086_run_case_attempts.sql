CREATE TABLE `run_case_attempts` (
	`id` varchar(26) NOT NULL,
	`test_run_case_id` varchar(26) NOT NULL,
	`attempt_no` int NOT NULL,
	`status` enum('pass','fail','blocked','skip') NOT NULL,
	`duration_ms` int unsigned,
	`comment` text,
	`steps` json,
	`executed_at` datetime NOT NULL,
	`executed_by` varchar(26),
	`post_id` varchar(26) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `run_case_attempts_id` PRIMARY KEY(`id`),
	CONSTRAINT `rca_run_case_attempt_unique` UNIQUE(`test_run_case_id`,`attempt_no`)
);
--> statement-breakpoint
ALTER TABLE `run_case_attempts` ADD CONSTRAINT `run_case_attempts_test_run_case_id_test_run_cases_id_fk` FOREIGN KEY (`test_run_case_id`) REFERENCES `test_run_cases`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `run_case_attempts` ADD CONSTRAINT `run_case_attempts_executed_by_users_id_fk` FOREIGN KEY (`executed_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;