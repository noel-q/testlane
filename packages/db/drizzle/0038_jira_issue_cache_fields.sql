-- Cache Jira issue type / priority / assignee on local mirror rows so list
-- hydration can write through and the UI never invents a type.
ALTER TABLE `defects` ADD COLUMN `external_type` varchar(100);
--> statement-breakpoint
ALTER TABLE `defects` ADD COLUMN `external_priority` varchar(100);
--> statement-breakpoint
ALTER TABLE `defects` ADD COLUMN `external_assignee` varchar(200);
--> statement-breakpoint
ALTER TABLE `requirements` ADD COLUMN `external_type` varchar(100);
--> statement-breakpoint
ALTER TABLE `requirements` ADD COLUMN `external_priority` varchar(100);
--> statement-breakpoint
ALTER TABLE `requirements` ADD COLUMN `external_assignee` varchar(200);
