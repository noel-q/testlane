-- WI-110 (users create their own API tokens): apiKeys.create becomes an enforced permission ("Create own API keys").
-- It was never checked or shown before (WI-38), so every stored value is reset to the default Riley set on
-- 2026-10-16: on for the built-in Super Admin, Administrator and Project Administrator roles, off for every other
-- role (custom roles are switched on in Role Management). Idempotent.
UPDATE `role_definitions` SET `permissions` = JSON_SET(`permissions`, '$."apiKeys.create"', true) WHERE `is_built_in` = 1 AND `name` IN ('Super Admin', 'Administrator', 'Project Administrator');
--> statement-breakpoint
UPDATE `role_definitions` SET `permissions` = JSON_SET(`permissions`, '$."apiKeys.create"', false) WHERE NOT (`is_built_in` = 1 AND `name` IN ('Super Admin', 'Administrator', 'Project Administrator')) AND `permissions` IS NOT NULL;
