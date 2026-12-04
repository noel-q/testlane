ALTER TABLE `test_cases` ADD `last_result` enum('not_run','pass','fail','blocked','skip') DEFAULT 'not_run' NOT NULL;--> statement-breakpoint
ALTER TABLE `test_cases` ADD `last_executed_at` datetime;--> statement-breakpoint
CREATE INDEX `tc_project_last_result_idx` ON `test_cases` (`project_id`,`last_result`);--> statement-breakpoint
-- Backfill last_result from test_run_cases (same semantics as LastResultService):
-- latest real result across all runs; not_run rows skipped; default stays not_run.
-- Chunked by 500 case ids so the UPDATE does not lock the whole table at volume.
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 0) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 500) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 1000) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 1500) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 2000) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 2500) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 3000) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 3500) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 4000) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 4500) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 5000) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 5500) chunk);--> statement-breakpoint
UPDATE `test_cases` tc
INNER JOIN (
  SELECT trc.test_case_id AS case_id, trc.status, trc.executed_at
  FROM test_run_cases trc
  INNER JOIN (
    SELECT test_case_id, MAX(executed_at) AS max_at
    FROM test_run_cases
    WHERE status <> 'not_run' AND executed_at IS NOT NULL
    GROUP BY test_case_id
  ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
  WHERE trc.status <> 'not_run'
) latest ON latest.case_id = tc.id
SET tc.last_result = latest.status, tc.last_executed_at = latest.executed_at
WHERE tc.id IN (SELECT case_id FROM (SELECT id AS case_id FROM test_cases ORDER BY id LIMIT 500 OFFSET 6000) chunk);