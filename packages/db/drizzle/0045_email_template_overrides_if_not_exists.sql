-- Forward fix: 0043_email_template_overrides is skipped on any database whose
-- latest __drizzle_migrations.created_at is already >= 0043's journal `when`
-- (1789553500000). 0044 is recorded at 1789554000000, and drizzle-orm 0.30
-- applies a migration only when that single high-water timestamp is strictly
-- less than the journal `when`. A skipped migration still exits 0.
-- This file is the same DDL as 0043, idempotent, with a later `when`.
-- Do not rewrite 0043's timestamp: databases that already applied it would
-- run the CREATE again.
CREATE TABLE IF NOT EXISTS `email_template_overrides` (
	`id` varchar(26) NOT NULL,
	`org_id` varchar(26) NOT NULL,
	`template_key` ENUM('auth.invite', 'auth.invite-sso', 'auth.password_reset', 'auth.password_changed', 'auth.password_expiry_warning', 'auth.account_disabled', 'report.share') NOT NULL,
	`custom_subject` varchar(500) NULL,
	`custom_body` text NULL,
	`updated_by` varchar(26) NULL,
	`created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `email_template_overrides_org_template_unique` UNIQUE KEY(`org_id`, `template_key`),
	CONSTRAINT `email_template_overrides_id` PRIMARY KEY(`id`),
	CONSTRAINT `email_template_overrides_org_id` FOREIGN KEY(`org_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION,
	CONSTRAINT `email_template_overrides_updated_by` FOREIGN KEY(`updated_by`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION,
	INDEX `email_template_overrides_org_id_idx` (`org_id`)
);
