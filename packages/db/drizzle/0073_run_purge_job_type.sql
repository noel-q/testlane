-- G7 (purge redesign, D-a): `run_purge` is the job type of a true purge of a run with 1,000 or more run cases,
-- run as a background job. Appended at the end of the list, so MySQL changes only the column metadata and existing
-- rows keep their values. No data change.
ALTER TABLE `bulk_jobs` MODIFY COLUMN `job_type` enum('run_create','run_duplicate','plan_set_cases','import_rollback','import_run','bulk_cases','bulk_add_to_run','project_delete','run_purge') NOT NULL;