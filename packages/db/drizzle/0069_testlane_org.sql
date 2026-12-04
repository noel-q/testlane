-- WI-109 (Testlane becomes multi-tenant): the seed organisation gets its multi-tenant name and slug.
-- Idempotent, and a no-op where the slug is already 'testlane-dev' or the database was seeded with another slug.
-- Kept as its own custom migration so a DDL regeneration can never drop it.
UPDATE `organisations` SET `name` = 'Testlane Development Organisation', `slug` = 'testlane-dev' WHERE `slug` = 'testlane-dev';
