-- WI-102 (Super Admin deletes any project): `deleting` is the state of a project whose delete job is running
-- (hidden and refused everywhere), and `project_delete` is that job's type. Both values are appended at the end
-- of their lists, so MySQL changes only the column metadata and existing rows keep their values. No data change.
ALTER TABLE `bulk_jobs` MODIFY COLUMN `job_type` enum('run_create','run_duplicate','plan_set_cases','import_rollback','import_run','bulk_cases','bulk_add_to_run','project_delete') NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` MODIFY COLUMN `status` enum('active','archived','deleting') NOT NULL DEFAULT 'active';