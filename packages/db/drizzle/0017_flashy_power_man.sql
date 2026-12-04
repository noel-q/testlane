CREATE TABLE `case_custom_field_values` (
	`id` varchar(26) NOT NULL,
	`case_id` varchar(26) NOT NULL,
	`field_id` varchar(26) NOT NULL,
	`value_text` text,
	`value_number` decimal(20,6),
	`value_boolean` boolean,
	`value_json` json,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `case_custom_field_values_id` PRIMARY KEY(`id`),
	CONSTRAINT `case_custom_field_unique` UNIQUE(`case_id`,`field_id`)
);
--> statement-breakpoint
CREATE TABLE `custom_field_definitions` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26) NOT NULL,
	`name` varchar(255) NOT NULL,
	`type` enum('text','multiline_text','number_integer','number_float','url','boolean','multi_select','date','datetime','duration') NOT NULL,
	`required` boolean NOT NULL DEFAULT false,
	`enabled` boolean NOT NULL DEFAULT true,
	`in_new_projects` boolean NOT NULL DEFAULT false,
	`as_dropdown` boolean NOT NULL DEFAULT false,
	`options_json` json,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `custom_field_definitions_id` PRIMARY KEY(`id`),
	CONSTRAINT `custom_field_org_name_unique` UNIQUE(`org_id`,`name`)
);
--> statement-breakpoint
CREATE TABLE `custom_field_project_assignments` (
	`id` varchar(26) NOT NULL,
	`field_id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	CONSTRAINT `custom_field_project_assignments_id` PRIMARY KEY(`id`),
	CONSTRAINT `custom_field_project_unique` UNIQUE(`field_id`,`project_id`)
);
--> statement-breakpoint
ALTER TABLE `case_custom_field_values` ADD CONSTRAINT `case_cf_values_case_fk` FOREIGN KEY (`case_id`) REFERENCES `test_cases`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `case_custom_field_values` ADD CONSTRAINT `case_cf_values_field_fk` FOREIGN KEY (`field_id`) REFERENCES `custom_field_definitions`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `custom_field_definitions` ADD CONSTRAINT `custom_fields_org_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `custom_field_project_assignments` ADD CONSTRAINT `custom_field_assign_field_fk` FOREIGN KEY (`field_id`) REFERENCES `custom_field_definitions`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `custom_field_project_assignments` ADD CONSTRAINT `custom_field_assign_project_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `case_custom_field_case_idx` ON `case_custom_field_values` (`case_id`);--> statement-breakpoint
CREATE INDEX `case_custom_field_field_idx` ON `case_custom_field_values` (`field_id`);--> statement-breakpoint
CREATE INDEX `custom_field_org_id_idx` ON `custom_field_definitions` (`org_id`);--> statement-breakpoint
CREATE INDEX `custom_field_assignment_field_idx` ON `custom_field_project_assignments` (`field_id`);--> statement-breakpoint
CREATE INDEX `custom_field_assignment_project_idx` ON `custom_field_project_assignments` (`project_id`);