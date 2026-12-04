-- BUG-466 part 2 (D2): the test plans, milestones, requirements and defects a Testiny import created, one row each,
-- moved out of the job's progress. One statement, idempotent: the FK and the index are inline (MySQL 8.0 has no
-- CREATE INDEX IF NOT EXISTS), with the names drizzle-kit generated, so the snapshot still matches. No back-fill: a
-- running job moves its old lists on its next slice, and the rollback also reads a finished job's progress.
CREATE TABLE IF NOT EXISTS `import_created_entities` (
	`job_id` varchar(26) NOT NULL,
	`kind` enum('plan','milestone','requirement','defect') NOT NULL,
	`entity_id` varchar(26) NOT NULL,
	CONSTRAINT `import_created_entities_job_id_kind_entity_id_pk` PRIMARY KEY(`job_id`,`kind`,`entity_id`),
	CONSTRAINT `import_created_entities_job_id_bulk_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `bulk_jobs`(`id`) ON DELETE cascade ON UPDATE no action,
	INDEX `ice_entity_idx` (`entity_id`)
);
