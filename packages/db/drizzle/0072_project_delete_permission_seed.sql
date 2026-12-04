-- WI-140 (Delete projects permission; testers' PRJA-1253): projects.delete becomes an enforced permission, decided
-- 2026-10-29 (D30, C32). Nothing read it before, so every stored value is reset to the default: on for the built-in
-- Super Admin and Administrator roles, off for every other role in every organisation (the built-in Project
-- Administrator stored true since 0042; custom roles copied from it may too). Only Super Admin and Administrator
-- roles can hold it. Idempotent.
UPDATE `role_definitions` SET `permissions` = JSON_SET(`permissions`, '$."projects.delete"', true) WHERE `is_built_in` = 1 AND `name` IN ('Super Admin', 'Administrator');
--> statement-breakpoint
UPDATE `role_definitions` SET `permissions` = JSON_SET(`permissions`, '$."projects.delete"', false) WHERE NOT (`is_built_in` = 1 AND `name` IN ('Super Admin', 'Administrator')) AND `permissions` IS NOT NULL;
