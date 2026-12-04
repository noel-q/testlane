-- Attachments: base64-in-DB content on the existing attachments_metadata table
-- (Task 12 / audit-sweep). Extends the Phase-2 S3-metadata scaffold rather than
-- creating a parallel attachments structure. s3_* become nullable for the
-- local demo phase; real S3 cutover is out of scope.
-- Hand-authored to match the 0002-0011 convention (no drizzle-kit generate).
ALTER TABLE `attachments_metadata` ADD `content_base64` longtext;--> statement-breakpoint
ALTER TABLE `attachments_metadata` MODIFY `s3_bucket` varchar(255) NULL;--> statement-breakpoint
ALTER TABLE `attachments_metadata` MODIFY `s3_key` varchar(1000) NULL;
