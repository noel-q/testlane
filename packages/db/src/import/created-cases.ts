/**
 * BUG-346: the cases an `import_run` created live in `import_created_cases`, one row each, not in the job's progress,
 * which is rewritten after every chunk or page. The CSV job writes a chunk's ids in the chunk's own transaction; the
 * Testiny job writes a page's ids right after the page. The rollback reads them back (plus old jobs' progress).
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { importCreatedCases, testCases } from '../../schema'
import { db } from '../index'
import { chunk } from '../utils/chunk'

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Up to this many ids per statement: a CSV chunk is 500 rows, a Testiny page 250, so one statement each. */
const INSERT_BATCH = 1_000

/** Records created case ids for a job. Duplicates are ignored, so a re-sent chunk or page writes nothing twice. */
export async function recordImportCreatedCases(tx: DbOrTx, jobId: string, caseIds: readonly string[]): Promise<void> {
  const unique = Array.from(new Set(caseIds.filter((id) => typeof id === 'string' && id.length > 0)))
  for (const ids of chunk(unique, INSERT_BATCH)) {
    await tx
      .insert(importCreatedCases)
      .values(ids.map((caseId) => ({ jobId, caseId })))
      .onDuplicateKeyUpdate({ set: { caseId: sql`case_id` } })
  }
}

/** Every case id the job recorded as created. */
export async function listImportCreatedCaseIds(jobId: string): Promise<string[]> {
  const rows = await db
    .select({ caseId: importCreatedCases.caseId })
    .from(importCreatedCases)
    .where(eq(importCreatedCases.jobId, jobId))
    .orderBy(asc(importCreatedCases.caseId))
  return rows.map((row) => row.caseId)
}

/**
 * What a rollback removes for an import job, without duplicates: the table's rows; `createdCaseIds` from the progress
 * of a job written before BUG-346's fix (it has no table rows); and, for a Testiny import whose page a crash cut short
 * (BUG-348), the project's cases with an external id in `progress.pendingPage.newExternalIds`. Those weren't in the
 * project before the page was sent, so the cut attempt wrote them; a job that failed for good there never recorded them.
 */
export async function importJobCreatedCaseIds(jobId: string, progressPayload: unknown, projectId: string): Promise<string[]> {
  const progress = progressPayload as { createdCaseIds?: unknown; pendingPage?: { newExternalIds?: unknown } } | null
  const legacy = progress?.createdCaseIds
  const fromProgress = Array.isArray(legacy) ? legacy.filter((id): id is string => typeof id === 'string') : []
  const pending = progress?.pendingPage?.newExternalIds
  const pendingIds = Array.isArray(pending) ? pending.filter((id): id is string => typeof id === 'string') : []
  const fromPendingPage: string[] = []
  for (const externalIds of chunk(pendingIds)) {
    const rows = await db
      .select({ id: testCases.id })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), eq(testCases.externalSource, 'testiny'), inArray(testCases.externalId, externalIds)))
    for (const row of rows) fromPendingPage.push(row.id)
  }
  return Array.from(new Set([...(await listImportCreatedCaseIds(jobId)), ...fromProgress, ...fromPendingPage]))
}
