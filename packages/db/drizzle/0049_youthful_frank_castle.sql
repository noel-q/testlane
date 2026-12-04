ALTER TABLE `project_roles` DROP FOREIGN KEY `project_roles_role_definition_id_role_definitions_id_fk`;
--> statement-breakpoint
ALTER TABLE `users` DROP FOREIGN KEY `users_role_definition_id_role_definitions_id_fk`;
--> statement-breakpoint
ALTER TABLE `project_roles` MODIFY COLUMN `role_definition_id` varchar(26) NOT NULL;--> statement-breakpoint
ALTER TABLE `users` MODIFY COLUMN `role_definition_id` varchar(26) NOT NULL;--> statement-breakpoint
ALTER TABLE `project_roles` ADD CONSTRAINT `project_roles_role_definition_id_role_definitions_id_fk` FOREIGN KEY (`role_definition_id`) REFERENCES `role_definitions`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `users` ADD CONSTRAINT `users_role_definition_id_role_definitions_id_fk` FOREIGN KEY (`role_definition_id`) REFERENCES `role_definitions`(`id`) ON DELETE restrict ON UPDATE no action;