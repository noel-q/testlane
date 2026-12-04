-- SCHEMA-01 checkpoint + BUG-09 fix.
--
-- Migrations 0001-0013 were applied without drizzle-kit tracking their schema
-- snapshots (meta/0001_snapshot.json .. meta/0013_snapshot.json never
-- existed -- only meta/0000_snapshot.json was present, hand-authored
-- alongside the first migration). Running `drizzle-kit generate` against
-- that stale baseline recomputed the full diff between migration 0000 and
-- the current schema.ts: 11 tables added since (api_keys, case_comments,
-- case_requirements, case_versions, dashboard_layouts, defects,
-- report_shares, requirements, role_definitions, run_case_events,
-- scheduled_runs) plus accumulated column/index changes on the original 20
-- tables -- all of which are ALREADY APPLIED against any DB that ran
-- migrations 0001-0013 for real. That redundant DDL is intentionally NOT
-- included below (it would fail with "table/column already exists" against
-- an already-migrated DB). meta/0014_snapshot.json is the freshly generated
-- and verified snapshot of the current schema.ts state, and stands in as the
-- new baseline for every `drizzle-kit generate` call from here on -- closing
-- SCHEMA-01 without needing to fabricate 13 historical snapshots.
--
-- The one genuinely new piece of schema below is `ref_counters` -- BUG-09's
-- root cause. It was previously created ad hoc by the seed script's raw
-- `CREATE TABLE IF NOT EXISTS` (src/seed/insert.ts, ensureRefCountersTable),
-- never by a tracked migration, so a DB whose ref_counters table predates
-- the requirement/defect enum widen could retain a stale 3-value ENUM
-- indefinitely -- RequirementService/DefectService's ref-minting INSERT
-- then fails with "Data truncated for column 'entity_type'" the instant a
-- requirement or defect is created. Modeled and migrated for real below,
-- idempotently (IF NOT EXISTS) since an already-seeded DB may already have
-- this table; ensureRefCountersTable's unconditional ENUM widen stays in
-- place in the seed script as a defensive fallback for DBs that seed before
-- ever running this migration.

CREATE TABLE IF NOT EXISTS `ref_counters` (
	`project_id` varchar(26) NOT NULL,
	`entity_type` enum('case','run','plan','requirement','defect') NOT NULL,
	`next_value` int unsigned NOT NULL DEFAULT 1,
	CONSTRAINT `ref_counters_project_id_entity_type_pk` PRIMARY KEY(`project_id`,`entity_type`)
);
--> statement-breakpoint
ALTER TABLE `ref_counters` ADD CONSTRAINT `ref_counters_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;
