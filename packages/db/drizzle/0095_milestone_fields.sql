-- N-WI-21 part 1 (milestones: Testiny parity, model and API): a milestone gets a project-unique `MS-<n>` reference,
-- a start date-time, a due date-time and a closed stamp (when and by whom); its status (Active or Closed) is derived
-- from `closed_at`, never stored. Hand-authored like 0094_help_content.sql. Forward-only.
--
-- `due_date` keeps its 0061 name and changes type from DATE to DATETIME in place: MySQL turns `2026-12-31` into
-- `2026-12-31 00:00:00`, so every stored day survives as midnight UTC. It stays nullable, and `ms_project_due_idx`
-- is unchanged. Existing milestones get refs per project in `created_at, id` order before the column turns NOT NULL
-- and before the unique index, and each project's `ref_counters` row starts after its highest.
ALTER TABLE `milestones` ADD `milestone_ref` varchar(20) NULL, ADD `start_at` datetime NULL, ADD `closed_at` datetime NULL, ADD `closed_by` varchar(26) NULL, MODIFY COLUMN `due_date` datetime NULL;--> statement-breakpoint
UPDATE `milestones` m JOIN (SELECT `id`, ROW_NUMBER() OVER (PARTITION BY `project_id` ORDER BY `created_at`, `id`) AS `n` FROM `milestones`) r ON r.`id` = m.`id` SET m.`milestone_ref` = CONCAT('MS-', r.`n`);--> statement-breakpoint
ALTER TABLE `milestones` MODIFY COLUMN `milestone_ref` varchar(20) NOT NULL;--> statement-breakpoint
ALTER TABLE `milestones` ADD CONSTRAINT `ms_project_ref_unique` UNIQUE(`project_id`,`milestone_ref`);--> statement-breakpoint
ALTER TABLE `milestones` ADD CONSTRAINT `milestones_closed_by_users_id_fk` FOREIGN KEY (`closed_by`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ref_counters` MODIFY COLUMN `entity_type` enum('case','run','plan','requirement','defect','milestone') NOT NULL;--> statement-breakpoint
INSERT INTO `ref_counters` (`project_id`, `entity_type`, `next_value`) SELECT `project_id`, 'milestone', COUNT(*) + 1 FROM `milestones` GROUP BY `project_id` ON DUPLICATE KEY UPDATE `next_value` = `next_value`;
