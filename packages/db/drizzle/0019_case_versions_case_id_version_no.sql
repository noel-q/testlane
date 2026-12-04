-- Per-case version history (task-10): listCaseVersions orders by
-- (case_id, version_no DESC). cv_case_id_idx alone still filesorts.
CREATE INDEX `cv_case_id_version_no_idx` ON `case_versions` (`case_id`, `version_no`);
