-- Forward-fixing migration for BUG-84 (internal notes).
--
-- Migrations 0030, 0031, 0033 and 0034 have `when` journal timestamps earlier than 0032's, so
-- drizzle's migrator (which fetches the single most-recently-applied timestamp once per run and
-- compares every entry against that one fixed value) has been silently skipping all four on every
-- incremental production deploy since they were added. A fresh/seeded dev DB isn't affected -- it
-- applies the whole journal unconditionally in one pass -- which is why this was invisible locally.
--
-- Rather than backfilling __drizzle_migrations out of band (three attempts at a one-off ECS task
-- to do that all hit unrelated Node/CLI edge cases and cost a lot of time for no result -- see
-- known-bugs.md), this migration just adds the same objects again, idempotently, through the
-- normal `pnpm db:migrate` step that already runs on every deploy. Column names, types, and
-- constraint/index names match the original four migrations exactly, so this doesn't leave
-- differently-named duplicate objects on either kind of environment.
--
-- First attempt at this (deployed via pipeline #174682/job #550614) used `ADD COLUMN IF NOT
-- EXISTS` / `ADD INDEX IF NOT EXISTS`, which is MySQL 8.0.29+ only. Production's actual MySQL/
-- Aurora version predates that, so it failed with a syntax error on the very first statement --
-- confirmed from the migrator's logs after the deploy pipeline was made to surface
-- the migrator's exit code and logs instead of silently warning (see the CI config). Nothing in
-- this migration had a chance to apply, so it's safe to just re-run corrected.
--
-- This version does the same idempotent adds via a temporary stored procedure that checks
-- information_schema before each ALTER, then drops itself -- standard MySQL syntax, no minimum
-- 8.0.x point release required. `CREATE TABLE IF NOT EXISTS` (below) has always been ordinary
-- SQL and needed no change.

-- From 0031_lowly_silver_fox: email_replies table (FK inlined so a fresh CREATE gets it in one
-- statement; on an environment where the table already exists, this whole statement is a no-op
-- and the FK it already has from the original migration is untouched)
CREATE TABLE IF NOT EXISTS `email_replies` (
	`id` varchar(26) NOT NULL,
	`email_message_id` varchar(26) NOT NULL,
	`from_address` varchar(320) NOT NULL,
	`subject` varchar(998) NOT NULL,
	`body_text` text NOT NULL,
	`received_at` datetime NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `email_replies_id` PRIMARY KEY(`id`),
	CONSTRAINT `email_replies_email_message_id_email_messages_id_fk` FOREIGN KEY (`email_message_id`) REFERENCES `email_messages`(`id`) ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint

-- From 0034_far_iceman: jira_integrations + jira_integration_project_scopes tables. Created in
-- the reverse of the original file order (jira_integrations first) so jira_integrations exists
-- before jira_integration_project_scopes's FK to it is inlined into its own CREATE TABLE.
CREATE TABLE IF NOT EXISTS `jira_integrations` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26) NOT NULL,
	`name` varchar(200) NOT NULL,
	`active` boolean NOT NULL DEFAULT true,
	`read_only` boolean NOT NULL DEFAULT false,
	`jira_site_url` varchar(500) NOT NULL,
	`jira_email` varchar(320) NOT NULL,
	`api_token_ciphertext` text,
	`updated_by` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `jira_integrations_id` PRIMARY KEY(`id`),
	CONSTRAINT `jira_integrations_org_id_organisations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organisations`(`id`) ON DELETE cascade ON UPDATE no action,
	CONSTRAINT `jira_integrations_updated_by_users_id_fk` FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `jira_integration_project_scopes` (
	`id` varchar(26) NOT NULL,
	`jira_integration_id` varchar(26) NOT NULL,
	`project_id` varchar(26) NOT NULL,
	`enabled_for_defects` boolean NOT NULL DEFAULT false,
	`enabled_for_requirements` boolean NOT NULL DEFAULT false,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `jira_integration_project_scopes_id` PRIMARY KEY(`id`),
	CONSTRAINT `jira_scope_int_proj_unique` UNIQUE(`jira_integration_id`,`project_id`),
	CONSTRAINT `jira_scope_integration_fk` FOREIGN KEY (`jira_integration_id`) REFERENCES `jira_integrations`(`id`) ON DELETE cascade ON UPDATE no action,
	CONSTRAINT `jira_integration_project_scopes_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint

-- Conditional ALTERs (added columns + indexes from 0030, 0031, 0033, 0034) via a self-dropping
-- stored procedure, since plain SQL has no IF/conditional DDL outside a procedure body and
-- `ADD COLUMN/INDEX IF NOT EXISTS` needs MySQL 8.0.29+ (confirmed unavailable on prod -- see
-- header). Sent as a single query, so no DELIMITER change is needed the way the mysql CLI would
-- require one.
DROP PROCEDURE IF EXISTS `_bug84_0037_apply`;--> statement-breakpoint
CREATE PROCEDURE `_bug84_0037_apply`()
BEGIN
  -- 0030_mute_nicolaos: email_messages.reply_token + unique constraint
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'email_messages' AND column_name = 'reply_token') THEN
    ALTER TABLE `email_messages` ADD COLUMN `reply_token` varchar(64);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'email_messages' AND index_name = 'em_reply_token_unique') THEN
    ALTER TABLE `email_messages` ADD UNIQUE INDEX `em_reply_token_unique` (`reply_token`);
  END IF;

  -- 0031_lowly_silver_fox: email_replies indexes (table itself created above via CREATE TABLE IF NOT EXISTS)
  IF NOT EXISTS (SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'email_replies' AND index_name = 'er_email_message_id_idx') THEN
    ALTER TABLE `email_replies` ADD INDEX `er_email_message_id_idx` (`email_message_id`);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'email_replies' AND index_name = 'er_received_at_idx') THEN
    ALTER TABLE `email_replies` ADD INDEX `er_received_at_idx` (`received_at`);
  END IF;

  -- 0033_watery_moondragon: defects/requirements .source + external_* columns
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'defects' AND column_name = 'source') THEN
    ALTER TABLE `defects` ADD COLUMN `source` enum('local','jira') DEFAULT 'local' NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'defects' AND column_name = 'external_summary') THEN
    ALTER TABLE `defects` ADD COLUMN `external_summary` varchar(500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'defects' AND column_name = 'external_status') THEN
    ALTER TABLE `defects` ADD COLUMN `external_status` varchar(100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'defects' AND column_name = 'last_synced_at') THEN
    ALTER TABLE `defects` ADD COLUMN `last_synced_at` datetime;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'requirements' AND column_name = 'source') THEN
    ALTER TABLE `requirements` ADD COLUMN `source` enum('local','jira') DEFAULT 'local' NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'requirements' AND column_name = 'external_key') THEN
    ALTER TABLE `requirements` ADD COLUMN `external_key` varchar(100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'requirements' AND column_name = 'external_url') THEN
    ALTER TABLE `requirements` ADD COLUMN `external_url` varchar(500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'requirements' AND column_name = 'external_summary') THEN
    ALTER TABLE `requirements` ADD COLUMN `external_summary` varchar(500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'requirements' AND column_name = 'external_status') THEN
    ALTER TABLE `requirements` ADD COLUMN `external_status` varchar(100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'requirements' AND column_name = 'last_synced_at') THEN
    ALTER TABLE `requirements` ADD COLUMN `last_synced_at` datetime;
  END IF;

  -- 0034_far_iceman: jira_integration_project_scopes + jira_integrations indexes (tables themselves created above)
  IF NOT EXISTS (SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'jira_integration_project_scopes' AND index_name = 'jira_scope_integration_id_idx') THEN
    ALTER TABLE `jira_integration_project_scopes` ADD INDEX `jira_scope_integration_id_idx` (`jira_integration_id`);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'jira_integration_project_scopes' AND index_name = 'jira_scope_project_id_idx') THEN
    ALTER TABLE `jira_integration_project_scopes` ADD INDEX `jira_scope_project_id_idx` (`project_id`);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'jira_integrations' AND index_name = 'jira_int_org_id_idx') THEN
    ALTER TABLE `jira_integrations` ADD INDEX `jira_int_org_id_idx` (`org_id`);
  END IF;
END;--> statement-breakpoint
CALL `_bug84_0037_apply`();--> statement-breakpoint
DROP PROCEDURE `_bug84_0037_apply`;
