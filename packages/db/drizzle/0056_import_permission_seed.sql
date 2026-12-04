-- WI-90 (R1, external IDs and the import permission): grant the new import.write key to the
-- Super Admin and Administrator built-in roles. JSON_SET keeps any edits a Super Admin made to
-- the built-in maps (WI-88). Idempotent: re-applying sets the same value.
UPDATE `role_definitions` SET `permissions` = JSON_SET(`permissions`, '$."import.write"', true) WHERE `is_built_in` = 1 AND `name` IN ('Super Admin', 'Administrator');
