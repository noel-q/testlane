ALTER TABLE `defects` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `defects` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `requirements` ADD `external_source` varchar(32);--> statement-breakpoint
ALTER TABLE `requirements` ADD `external_id` varchar(64);--> statement-breakpoint
ALTER TABLE `defects` ADD CONSTRAINT `def_project_external_unique` UNIQUE(`project_id`,`external_source`,`external_id`);--> statement-breakpoint
ALTER TABLE `requirements` ADD CONSTRAINT `req_project_external_unique` UNIQUE(`project_id`,`external_source`,`external_id`);--> statement-breakpoint
CREATE INDEX `def_project_external_key_idx` ON `defects` (`project_id`,`external_key`);--> statement-breakpoint
CREATE INDEX `req_project_external_key_idx` ON `requirements` (`project_id`,`external_key`);