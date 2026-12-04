DROP INDEX `user_org_role_idx` ON `users`;--> statement-breakpoint
ALTER TABLE `project_roles` DROP COLUMN `role`;--> statement-breakpoint
ALTER TABLE `users` DROP COLUMN `global_role`;