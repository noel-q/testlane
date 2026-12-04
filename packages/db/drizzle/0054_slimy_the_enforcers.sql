CREATE TABLE `scheduler_jobs` (
	`job_key` varchar(64) NOT NULL,
	`last_started_at` datetime,
	`last_finished_at` datetime,
	`last_status` enum('ok','error','skipped'),
	`last_error` varchar(1000),
	`last_result` json,
	`lease_until` datetime,
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `scheduler_jobs_job_key` PRIMARY KEY(`job_key`)
);
