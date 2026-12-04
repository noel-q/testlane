-- VF-40 (Automated results ingestion API): a run made by the automation ingest is flagged (`is_automated`) and keeps
-- the pipeline that posted it (`automation_source`) and its environment fields (`automation_fields`, a flat JSON object);
-- `automation_ingest` is the job type for reports too large for one request. All three columns are set only by the
-- ingest; every existing run reads false and null. The job type is appended at the end of the list (after 0073's
-- `run_purge`, which the list keeps), so MySQL changes only the column metadata and existing rows keep their values.
-- No data change.
ALTER TABLE `bulk_jobs` MODIFY COLUMN `job_type` enum('run_create','run_duplicate','plan_set_cases','import_rollback','import_run','bulk_cases','bulk_add_to_run','project_delete','run_purge','automation_ingest') NOT NULL;--> statement-breakpoint
ALTER TABLE `test_runs` ADD `is_automated` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `test_runs` ADD `automation_source` varchar(32);--> statement-breakpoint
ALTER TABLE `test_runs` ADD `automation_fields` json;--> statement-breakpoint
CREATE INDEX `run_project_automated_idx` ON `test_runs` (`project_id`,`is_automated`);