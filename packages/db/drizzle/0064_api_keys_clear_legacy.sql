-- WI-98 (R9, API tokens): the legacy api_keys rows are display strings that never
-- authenticated anything. The next migration adds user_id ... NOT NULL and token_hash
-- NOT NULL, which fail on a table that still has rows (Dev has some), so clear it first.
-- Kept in its own custom migration so a regeneration of the DDL can never drop it.
DELETE FROM `api_keys`;
