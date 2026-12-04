-- WI-202 (a Super Admin can grant "Add automatically in new projects" and "Required on all projects"): the new role
-- permission customFields.orgWide (Manage custom fields for all projects), decided 2026-11-14 (D1 to D4, D10). WI-167's
-- behaviour stays until a Super Admin changes it: on for the built-in Super Admin role, off for every other role in
-- every organisation (the built-in Administrator role included). Only Super Admin and Administrator roles can hold it.
-- JSON_SET only, so every other key a Super Admin edited on a built-in role survives (WI-88). Idempotent.
UPDATE `role_definitions` SET `permissions` = JSON_SET(`permissions`, '$."customFields.orgWide"', true) WHERE `is_built_in` = 1 AND `name` = 'Super Admin' AND `permissions` IS NOT NULL;
--> statement-breakpoint
UPDATE `role_definitions` SET `permissions` = JSON_SET(`permissions`, '$."customFields.orgWide"', false) WHERE NOT (`is_built_in` = 1 AND `name` = 'Super Admin') AND `permissions` IS NOT NULL;
