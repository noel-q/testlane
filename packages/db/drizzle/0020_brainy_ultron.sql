-- GAP-06: per-project custom-field activation. Default false matches the
-- previous browser-local default (empty activeCustomFieldIds).
ALTER TABLE `custom_field_project_assignments` ADD `active` boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- Backfill: activate an assignment when that project already holds at least
-- one typed case value for the field. That is the only durable signal that
-- the field was in use; leaving every row false would hide those fields on
-- deploy. Assignments with no stored values stay inactive.
UPDATE `custom_field_project_assignments` AS `a`
INNER JOIN `case_custom_field_values` AS `v` ON `v`.`field_id` = `a`.`field_id`
INNER JOIN `test_cases` AS `c` ON `c`.`id` = `v`.`case_id` AND `c`.`project_id` = `a`.`project_id`
SET `a`.`active` = true;
