/**
 * LastResultService — the only sanctioned writer of test_cases.last_result
 * and last_executed_at.
 *
 * Semantics (B1, filtering/task-02):
 *   - Latest real result across *all* runs (not scoped to a run/plan/folder).
 *   - Archived and sealed runs count.
 *   - A case with no real-result history is `not_run` (a real value, not null).
 *   - Cleared results (`not_run` on test_run_cases) are skipped; the latest
 *     remaining real result wins, else `not_run`.
 *   - Recomputes from test_run_cases. Does not trust the triggering write.
 *
 * Vacuous service paths (do not exist today — if added, they must call this
 * helper): removeCasesFromRun, deleteRun. Run lifecycle (seal/archive/reopen)
 * is a no-op under B1 — archived/sealed runs still count, so updateRun does
 * not recompute.
 */

import { inArray, sql } from 'drizzle-orm'
import { testCases } from '../schema'
import { db } from '../src/index'

type WriteClient = Pick<typeof db, 'update'>

const CHUNK = 100

/**
 * Recompute last_result / last_executed_at for the given case ids from
 * test_run_cases. Call inside the same transaction as the triggering write.
 *
 * `preserveUpdatedAt` (WI-94, import-mode result writes only): set `updated_at`
 * to itself in the same UPDATE, so MySQL's ON UPDATE doesn't bump an imported
 * case's date. Normal result writes leave it false and bump as before.
 */
export async function recomputeLastResults(
  tx: WriteClient,
  caseIds: string[],
  opts: { preserveUpdatedAt?: boolean } = {},
): Promise<void> {
  const unique = [...new Set(caseIds.filter(Boolean))]
  if (unique.length === 0) return
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK)
    await tx
      .update(testCases)
      .set({
        lastResult: sql`COALESCE((
          SELECT trc.status
          FROM test_run_cases trc
          WHERE trc.test_case_id = ${testCases.id}
            AND trc.status <> 'not_run'
            AND trc.executed_at IS NOT NULL
          ORDER BY trc.executed_at DESC, trc.updated_at DESC
          LIMIT 1
        ), 'not_run')`,
        lastExecutedAt: sql`(
          SELECT trc.executed_at
          FROM test_run_cases trc
          WHERE trc.test_case_id = ${testCases.id}
            AND trc.status <> 'not_run'
            AND trc.executed_at IS NOT NULL
          ORDER BY trc.executed_at DESC, trc.updated_at DESC
          LIMIT 1
        )`,
        ...(opts.preserveUpdatedAt ? { updatedAt: sql`${testCases.updatedAt}` } : {}),
      })
      .where(inArray(testCases.id, chunk))
  }
}

export interface LastResultMismatch {
  caseId: string
  stored: string
  expected: string
  storedExecutedAt: Date | null
  expectedExecutedAt: Date | null
}

export async function findLastResultMismatches(
  projectId?: string,
): Promise<LastResultMismatch[]> {
  const projectClause = projectId ? sql`AND tc.project_id = ${projectId}` : sql``
  const rows = await db.execute(sql`
    SELECT
      tc.id AS case_id,
      tc.last_result AS stored_status,
      COALESCE(latest.status, 'not_run') AS expected,
      tc.last_executed_at AS stored_executed_at,
      latest.executed_at AS expected_executed_at
    FROM test_cases tc
    LEFT JOIN (
      SELECT trc.test_case_id, trc.status, trc.executed_at
      FROM test_run_cases trc
      INNER JOIN (
        SELECT test_case_id, MAX(executed_at) AS max_at
        FROM test_run_cases
        WHERE status <> 'not_run' AND executed_at IS NOT NULL
        GROUP BY test_case_id
      ) m ON m.test_case_id = trc.test_case_id AND m.max_at = trc.executed_at
      WHERE trc.status <> 'not_run'
    ) latest ON latest.test_case_id = tc.id
    WHERE (
      tc.last_result <> COALESCE(latest.status, 'not_run')
      OR (tc.last_executed_at IS NULL) <> (latest.executed_at IS NULL)
      OR tc.last_executed_at <> latest.executed_at
    )
    ${projectClause}
  `)
  const raw = rows as unknown
  const list: Record<string, unknown>[] = Array.isArray(raw)
    ? Array.isArray(raw[0])
      ? (raw[0] as Record<string, unknown>[])
      : typeof raw[0] === 'object' && raw[0] !== null && !('affectedRows' in (raw[0] as object))
        ? (raw as Record<string, unknown>[])
        : []
    : ((raw as { rows?: Record<string, unknown>[] }).rows ?? [])
  return list.map((row) => ({
    caseId: String(row.case_id ?? row.caseId),
    stored: String(row.stored_status ?? row.stored),
    expected: String(row.expected),
    storedExecutedAt: (row.stored_executed_at as Date | null) ?? null,
    expectedExecutedAt: (row.expected_executed_at as Date | null) ?? null,
  }))
}

/** Repair mismatches. Report-only is the default on the CLI. */
export async function repairLastResultMismatches(projectId?: string): Promise<number> {
  const mismatches = await findLastResultMismatches(projectId)
  if (mismatches.length === 0) return 0
  await db.transaction(async (tx) => {
    await recomputeLastResults(tx, mismatches.map((m) => m.caseId))
  })
  return mismatches.length
}
