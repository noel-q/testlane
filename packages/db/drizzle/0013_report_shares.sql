-- Shareable report links (Task 12 / audit-sweep).
-- Unguessable-token public links with a frozen snapshot JSON payload.
-- Hand-authored to match the 0002-0012 convention (no drizzle-kit generate).
CREATE TABLE `report_shares` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26),
	`project_id` varchar(26) NOT NULL,
	`token` varchar(64) NOT NULL,
	`title` varchar(255) NOT NULL,
	`scope_type` varchar(20) NOT NULL,
	`scope_id` varchar(26),
	`range_runs` int NOT NULL DEFAULT 6,
	`compare` boolean NOT NULL DEFAULT false,
	`snapshot` json NOT NULL,
	`created_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`expires_at` timestamp NOT NULL,
	`revoked_at` datetime,
	CONSTRAINT `report_shares_id` PRIMARY KEY(`id`),
	CONSTRAINT `report_shares_token_unique` UNIQUE(`token`)
);
--> statement-breakpoint
ALTER TABLE `report_shares` ADD CONSTRAINT `report_shares_org_id_organisations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `report_shares` ADD CONSTRAINT `report_shares_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `report_shares` ADD CONSTRAINT `report_shares_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `report_shares_project_idx` ON `report_shares` (`project_id`);
