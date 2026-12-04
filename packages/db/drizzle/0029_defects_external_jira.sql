-- Optional external tracker linkage on defect entities (Jira MVP).
ALTER TABLE `defects` ADD `external_key` varchar(100);--> statement-breakpoint
ALTER TABLE `defects` ADD `external_url` varchar(500);
