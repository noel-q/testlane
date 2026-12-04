ALTER TABLE `bulk_job_chunks` ADD `status` enum('pending','done') DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE `bulk_job_chunks` ADD `result` json;