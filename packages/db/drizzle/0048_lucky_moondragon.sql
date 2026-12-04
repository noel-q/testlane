-- ROLE-UNIFY-01: add role_definitions.level (lowest number = highest access).
-- Default 3 is the Editor-tier placeholder for custom (non-built-in) rows (GAP-02).
-- drizzle-kit generate also emitted CREATE TABLE / ALTER replay of 0037–0047
-- because meta snapshots last stopped at 0036; those objects already exist and
-- were stripped from this file. The matching 0048_snapshot.json is the current
-- schema (including `level`) so the next generate diffs cleanly.
ALTER TABLE `role_definitions` ADD `level` int DEFAULT 3 NOT NULL;
--> statement-breakpoint
-- ROLE-UNIFY-01 data backfill
-- Rename Owner → Super Admin. Idempotent: WHERE name = 'Owner' is a no-op on re-run.
UPDATE `role_definitions` SET `name` = 'Super Admin' WHERE `name` = 'Owner';
--> statement-breakpoint
-- Stamp built-in levels (lowest number = highest access). Custom rows stay at the
-- column default (3 = Editor-tier placeholder; GAP-02).
UPDATE `role_definitions` SET `level` = 0 WHERE `is_built_in` = 1 AND `name` = 'Super Admin';
--> statement-breakpoint
UPDATE `role_definitions` SET `level` = 1 WHERE `is_built_in` = 1 AND `name` = 'Administrator';
--> statement-breakpoint
UPDATE `role_definitions` SET `level` = 2 WHERE `is_built_in` = 1 AND `name` = 'Project Administrator';
--> statement-breakpoint
UPDATE `role_definitions` SET `level` = 3 WHERE `is_built_in` = 1 AND `name` = 'Editor';
--> statement-breakpoint
UPDATE `role_definitions` SET `level` = 4 WHERE `is_built_in` = 1 AND `name` = 'Run Manager';
--> statement-breakpoint
UPDATE `role_definitions` SET `level` = 5 WHERE `is_built_in` = 1 AND `name` = 'Run Executor';
--> statement-breakpoint
UPDATE `role_definitions` SET `level` = 6 WHERE `is_built_in` = 1 AND `name` = 'Viewer';
--> statement-breakpoint
UPDATE `role_definitions` SET `level` = 3 WHERE `is_built_in` = 0;
--> statement-breakpoint
-- Backfill users.role_definition_id from global_role → representative built-in name.
-- contributor → Editor (existing GLOBAL_TO_ADMIN_ROLE representative). NULL FKs only.
UPDATE `users` u
INNER JOIN `role_definitions` rd
  ON rd.`org_id` = u.`org_id`
  AND rd.`name` = CASE u.`global_role`
    WHEN 'super_admin' THEN 'Super Admin'
    WHEN 'admin' THEN 'Administrator'
    WHEN 'contributor' THEN 'Editor'
    WHEN 'viewer' THEN 'Viewer'
  END
SET u.`role_definition_id` = rd.`id`
WHERE u.`role_definition_id` IS NULL;
--> statement-breakpoint
-- Same mapping for project_roles.role (no super_admin at project scope).
UPDATE `project_roles` pr
INNER JOIN `projects` p ON p.`id` = pr.`project_id`
INNER JOIN `role_definitions` rd
  ON rd.`org_id` = p.`org_id`
  AND rd.`name` = CASE pr.`role`
    WHEN 'admin' THEN 'Administrator'
    WHEN 'contributor' THEN 'Editor'
    WHEN 'viewer' THEN 'Viewer'
  END
SET pr.`role_definition_id` = rd.`id`
WHERE pr.`role_definition_id` IS NULL;
