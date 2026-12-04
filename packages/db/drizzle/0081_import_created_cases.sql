CREATE TABLE `import_created_cases` (
	`job_id` varchar(26) NOT NULL,
	`case_id` varchar(26) NOT NULL,
	CONSTRAINT `import_created_cases_job_id_case_id_pk` PRIMARY KEY(`job_id`,`case_id`)
);
--> statement-breakpoint
ALTER TABLE `import_created_cases` ADD CONSTRAINT `import_created_cases_job_id_bulk_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `bulk_jobs`(`id`) ON DELETE cascade ON UPDATE no action;