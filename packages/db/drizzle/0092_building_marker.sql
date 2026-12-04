-- WI-116 (copies, clones and imports stay hidden until their job finishes): `building_job_id` marks a folder or case a
-- background job is still building (written hidden: recycled with no recycler, and cases archived), so the Recycle
-- Bin, restore and purge can leave it out and the job can reveal or discard what it built. No foreign key: finished
-- jobs are purged after 14 days and must never cascade into cases. BUG-274 (cloning a very large project loads it all
-- into memory): `building` is the state of a project a `project_clone` job is still filling. Enum values are appended
-- at the end of their lists, so MySQL changes only the column metadata. Nullable columns added at the end (instant on
-- MySQL 8); the two index builds are online but read the whole table. No data change.
ALTER TABLE `bulk_jobs` MODIFY COLUMN `job_type` enum('run_create','run_duplicate','plan_set_cases','import_rollback','import_run','bulk_cases','bulk_add_to_run','project_delete','run_purge','automation_ingest','project_clone') NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` MODIFY COLUMN `status` enum('active','archived','deleting','building') NOT NULL DEFAULT 'active';--> statement-breakpoint
ALTER TABLE `folders` ADD `building_job_id` varchar(26);--> statement-breakpoint
ALTER TABLE `test_cases` ADD `building_job_id` varchar(26);--> statement-breakpoint
CREATE INDEX `folder_building_job_idx` ON `folders` (`building_job_id`);--> statement-breakpoint
CREATE INDEX `tc_building_job_idx` ON `test_cases` (`building_job_id`);