-- Epic 12 / GAP-02: attach a role_definitions row to a user or project
-- membership, and keep the four-level enum as the null-FK fallback.
-- Permissions JSON stays a free-form map; legacy 16-key blobs are remapped
-- on read (packages/db/src/rbac/permissions.ts#normalizeRolePermissions).
ALTER TABLE `users` ADD `role_definition_id` varchar(26);--> statement-breakpoint
ALTER TABLE `project_roles` ADD `role_definition_id` varchar(26);--> statement-breakpoint
ALTER TABLE `users` ADD CONSTRAINT `users_role_definition_id_role_definitions_id_fk` FOREIGN KEY (`role_definition_id`) REFERENCES `role_definitions`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `project_roles` ADD CONSTRAINT `project_roles_role_definition_id_role_definitions_id_fk` FOREIGN KEY (`role_definition_id`) REFERENCES `role_definitions`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `user_role_definition_idx` ON `users` (`role_definition_id`);--> statement-breakpoint
CREATE INDEX `pr_role_definition_idx` ON `project_roles` (`role_definition_id`);
