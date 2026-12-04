-- WI-134 (run policies, per organisation): the organisation's two run policies, the same JSON shape as
-- `projects.settings`, keys `allowReopeningTestRuns` and `allowEditingTestResults` (`unlimited | never | admins_only`).
-- Nullable, forward-only, no data change: existing rows stay NULL, which reads as Unlimited for both (today's behaviour).
ALTER TABLE `organisations` ADD `settings` json NULL AFTER `is_active`;
