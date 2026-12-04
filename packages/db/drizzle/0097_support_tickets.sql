-- N-WI-22 (support tickets in Testlane, without the AI), part 1: the support flag on users (platform level, not a
-- role) and the four support_* tables: tickets (global SUP-<n> number), their timeline, their links to Testlane records
-- and Jira, and the pause intervals of the resolution clock. The tables stand alone so the feature can split out
-- later. Hand-authored; additive only: two user columns with defaults (no backfill) and new tables.
ALTER TABLE `users` ADD `support_tier` enum('sda','se');
--> statement-breakpoint
ALTER TABLE `users` ADD `support_lead` boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE `support_tickets` (
	`id` varchar(26) NOT NULL,
	`number` int AUTO_INCREMENT NOT NULL,
	`org_id` varchar(26),
	`project_id` varchar(26),
	`reporter_user_id` varchar(26),
	`reporter_name` varchar(255) NOT NULL,
	`reporter_email` varchar(320) NOT NULL,
	`source` enum('testlane','email') NOT NULL DEFAULT 'testlane',
	`summary` varchar(200) NOT NULL,
	`description` text NOT NULL,
	`kind` enum('problem','question','request','feedback') NOT NULL,
	`urgency` enum('blocks','slows','minor') NOT NULL,
	`impact` enum('org','team','one_user') NOT NULL DEFAULT 'one_user',
	`priority` enum('P1','P2','P3','P4','P5') NOT NULL,
	`priority_overridden` boolean NOT NULL DEFAULT false,
	`state` enum('new','open','waiting','resolved','closed','cancelled') NOT NULL DEFAULT 'new',
	`waiting_reason` enum('reporter','internal','jira','release','rca_capa'),
	`tier` enum('sda','se') NOT NULL DEFAULT 'sda',
	`category` varchar(100),
	`subcategory` varchar(100),
	`tags` json NOT NULL,
	`assignee_user_id` varchar(26),
	`context` json,
	`first_response_due_at` datetime,
	`first_responded_at` datetime,
	`resolution_due_at` datetime,
	`resolution_target_minutes` int,
	`resolved_at` datetime,
	`closed_at` datetime,
	`cancelled_at` datetime,
	`last_public_by` enum('reporter','staff'),
	`last_public_at` datetime,
	`reporter_seen_at` datetime,
	`reopened_count` int NOT NULL DEFAULT 0,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `support_tickets_id` PRIMARY KEY(`id`),
	CONSTRAINT `support_tickets_number_unique` UNIQUE(`number`)
);
--> statement-breakpoint
CREATE TABLE `support_events` (
	`id` varchar(26) NOT NULL,
	`ticket_id` varchar(26) NOT NULL,
	`kind` enum('created','reply','note','state_changed','field_changed','assigned','link_added','link_removed','rca_draft','rca','auto_closed','reopened') NOT NULL,
	`visibility` enum('public','internal') NOT NULL,
	`actor_kind` enum('reporter','staff','system') NOT NULL,
	`actor_user_id` varchar(26),
	`actor_name` varchar(255) NOT NULL,
	`body` mediumtext,
	`field` varchar(50),
	`old_value` json,
	`new_value` json,
	`approved_event_id` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `support_events_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `support_links` (
	`id` varchar(26) NOT NULL,
	`ticket_id` varchar(26) NOT NULL,
	`kind` enum('testlane','jira','ticket') NOT NULL,
	`target_type` enum('project','test_run','test_case','test_plan','defect','requirement','jira_issue','ticket') NOT NULL,
	`target_id` varchar(64),
	`target_key` varchar(64) NOT NULL,
	`project_id` varchar(26),
	`relation` enum('related','duplicate_of','follow_up_of') NOT NULL DEFAULT 'related',
	`created_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `support_links_id` PRIMARY KEY(`id`),
	CONSTRAINT `support_links_target_unique` UNIQUE(`ticket_id`,`kind`,`target_type`,`target_key`)
);
--> statement-breakpoint
CREATE TABLE `support_pauses` (
	`id` varchar(26) NOT NULL,
	`ticket_id` varchar(26) NOT NULL,
	`reason` enum('reporter','jira','release','resolved') NOT NULL,
	`started_at` datetime NOT NULL,
	`ended_at` datetime,
	`started_by` varchar(26),
	`ended_by` varchar(26),
	CONSTRAINT `support_pauses_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `support_events` ADD CONSTRAINT `support_events_ticket_id_support_tickets_id_fk` FOREIGN KEY (`ticket_id`) REFERENCES `support_tickets`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_events` ADD CONSTRAINT `support_events_actor_user_id_users_id_fk` FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_links` ADD CONSTRAINT `support_links_ticket_id_support_tickets_id_fk` FOREIGN KEY (`ticket_id`) REFERENCES `support_tickets`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_links` ADD CONSTRAINT `support_links_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_pauses` ADD CONSTRAINT `support_pauses_ticket_id_support_tickets_id_fk` FOREIGN KEY (`ticket_id`) REFERENCES `support_tickets`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_pauses` ADD CONSTRAINT `support_pauses_started_by_users_id_fk` FOREIGN KEY (`started_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_pauses` ADD CONSTRAINT `support_pauses_ended_by_users_id_fk` FOREIGN KEY (`ended_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_tickets` ADD CONSTRAINT `support_tickets_org_id_organisations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_tickets` ADD CONSTRAINT `support_tickets_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_tickets` ADD CONSTRAINT `support_tickets_reporter_user_id_users_id_fk` FOREIGN KEY (`reporter_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `support_tickets` ADD CONSTRAINT `support_tickets_assignee_user_id_users_id_fk` FOREIGN KEY (`assignee_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `support_events_ticket_created_idx` ON `support_events` (`ticket_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `support_pauses_ticket_started_idx` ON `support_pauses` (`ticket_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `support_tickets_state_priority_idx` ON `support_tickets` (`state`,`priority`);
--> statement-breakpoint
CREATE INDEX `support_tickets_assignee_state_idx` ON `support_tickets` (`assignee_user_id`,`state`);
--> statement-breakpoint
CREATE INDEX `support_tickets_org_created_idx` ON `support_tickets` (`org_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `support_tickets_reporter_created_idx` ON `support_tickets` (`reporter_user_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `support_tickets_state_resolved_idx` ON `support_tickets` (`state`,`resolved_at`);
