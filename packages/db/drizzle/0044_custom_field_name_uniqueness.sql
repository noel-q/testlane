-- BUG-137: custom field names are unique among fields that are simultaneously
-- active on the same project, not organisation-wide. The shared catalog stays;
-- two projects can each mint an independent same-named field. Application-level
-- checks in CustomFieldService replace this index.
ALTER TABLE `custom_field_definitions` DROP INDEX `custom_field_org_name_unique`;
