-- WI-212 (saved reports: a description, and edit a saved report's scope, range and Compare): an optional plain-text
-- description on a saved report, at most 1,000 characters (SavedReportService trims it and stores empty as NULL).
-- Hand-authored like 0093_saved_reports.sql (BUG-587: meta/ has no snapshot for 0093 or 0094). Additive: a nullable
-- column, no data change.
ALTER TABLE `saved_reports` ADD `description` varchar(1000);
