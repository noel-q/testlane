-- Mail Phase 5 task-02: email_template_overrides table
-- Stores admin-customized subject and body text overrides for each email template.
-- One row per organisation per template key, enforced by unique constraint.
-- Nullable subject/body fields mean "fall back to the hardcoded template default".
CREATE TABLE `email_template_overrides` (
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
	CONSTRAINT `email_template_overrides_updated_by` FOREIGN KEY(`updated_by`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE INDEX `email_template_overrides_org_id_idx` ON `email_template_overrides`(`org_id`);
