-- perf-deep-dive/task-01-missing-indexes.md
-- Plan finding 6 (PERF indexes for hot list and execution queries).
-- Generated via `pnpm db:generate` (emitted 0021_supreme_ender_wiggin.sql —
-- 0021 is reserved for Mail Phase 1), then retargeted to 0022 and wrapped
-- in information_schema guards. MySQL 8.0 has no CREATE INDEX IF NOT EXISTS.
-- rce_run_case_at_idx was in the generate output and was removed after EXPLAIN
-- showed no plan change on runs/read.ts:368-381.
--
-- NOT added here (already covered or deferred):
--   defects (project_id, defect_ref) — def_project_ref_unique already serves it
--   requirements (project_id, requirement_ref) — req_project_ref_unique
--   run_step_results (test_run_case_id, step_snapshot_id) — rsr_run_case_step_unique;
--     covering variant rsr_run_case_step_status_idx is added instead
--   case_versions (case_id, version_no) — cv_case_id_version_no_idx from 0019
--   test_plans (project_id, status, updated_at) — deferred to task 03 with pagination

-- Guarded add: tc_project_archived_pos_idx
-- Serves listCases (TestCaseService.ts:732) WHERE project_id + is_archived
-- (:739-742) ORDER BY position, created_at (:766).
SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE table_schema = DATABASE()
    AND table_name = 'test_cases'
    AND index_name = 'tc_project_archived_pos_idx'
);
--> statement-breakpoint
SET @ddl := IF(@idx_exists = 0,
  'CREATE INDEX `tc_project_archived_pos_idx` ON `test_cases` (`project_id`,`is_archived`,`position`,`created_at`)',
  'DO 0');
--> statement-breakpoint
PREPARE stmt FROM @ddl;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

-- Guarded add: tc_project_folder_archived_pos_idx
-- Serves listCases folder filter (TestCaseService.ts:749-766):
-- WHERE project_id + folder_id IN (…) + is_archived ORDER BY position, created_at.
-- Multi-id IN lists still filesort; the index is for the WHERE range.
SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE table_schema = DATABASE()
    AND table_name = 'test_cases'
    AND index_name = 'tc_project_folder_archived_pos_idx'
);
--> statement-breakpoint
SET @ddl := IF(@idx_exists = 0,
  'CREATE INDEX `tc_project_folder_archived_pos_idx` ON `test_cases` (`project_id`,`folder_id`,`is_archived`,`position`)',
  'DO 0');
--> statement-breakpoint
PREPARE stmt FROM @ddl;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

-- Guarded add: rsr_run_case_step_status_idx
-- Covering variant for runs/read.ts:333-340
-- (SELECT test_run_case_id, step_snapshot_id, status WHERE test_run_case_id IN (…)).
-- Existing unique rsr_run_case_step_unique serves the WHERE but not status.
SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE table_schema = DATABASE()
    AND table_name = 'run_step_results'
    AND index_name = 'rsr_run_case_step_status_idx'
);
--> statement-breakpoint
SET @ddl := IF(@idx_exists = 0,
  'CREATE INDEX `rsr_run_case_step_status_idx` ON `run_step_results` (`test_run_case_id`,`step_snapshot_id`,`status`)',
  'DO 0');
--> statement-breakpoint
PREPARE stmt FROM @ddl;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

-- Guarded add: tpc_plan_position_idx
-- Serves listPlans membership (TestPlanService.ts:298-310)
-- WHERE test_plan_id IN (…) ORDER BY position.
-- INERT until task 03 changes ORDER BY to (test_plan_id, position).
-- tpc_test_plan_id_idx is a redundant prefix after this; do not drop it here.
SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE table_schema = DATABASE()
    AND table_name = 'test_plan_cases'
    AND index_name = 'tpc_plan_position_idx'
);
--> statement-breakpoint
SET @ddl := IF(@idx_exists = 0,
  'CREATE INDEX `tpc_plan_position_idx` ON `test_plan_cases` (`test_plan_id`,`position`)',
  'DO 0');
--> statement-breakpoint
PREPARE stmt FROM @ddl;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

-- rce_run_case_at_idx was generated then DROPPED from this migration:
-- EXPLAIN of runs/read.ts:368-381 is unchanged (still drives from
-- test_run_cases and filesorts ORDER BY at). Task rule: unchanged
-- EXPLAIN does not ship.

-- Guarded add: am_project_entity_active_uploaded_idx
-- Serves listAttachments (AttachmentService.ts:171-182)
-- WHERE project_id + entity_type + entity_id + is_deleted ORDER BY uploaded_at DESC.
SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE table_schema = DATABASE()
    AND table_name = 'attachments_metadata'
    AND index_name = 'am_project_entity_active_uploaded_idx'
);
--> statement-breakpoint
SET @ddl := IF(@idx_exists = 0,
  'CREATE INDEX `am_project_entity_active_uploaded_idx` ON `attachments_metadata` (`project_id`,`entity_type`,`entity_id`,`is_deleted`,`uploaded_at`)',
  'DO 0');
--> statement-breakpoint
PREPARE stmt FROM @ddl;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
