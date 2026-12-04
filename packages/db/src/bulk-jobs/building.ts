/**
 * WI-116 (copies, clones and imports stay hidden until their job finishes; testlane-shared.mdc §1): folders and cases a
 * background job is still building. They are written the way a large Test Run is built (BUILDING_RUN in
 * TestRunService): a building case is archived and in the recycle bin with no one who recycled it, a building folder
 * in the recycle bin with no one who recycled it, and both carry `building_job_id`. Every live read already filters
 * `isArchived = false` or `recycledAt IS NULL`, so only the readers of recycled rows (the Recycle Bin, restore, purge)
 * filter `buildingJobId IS NULL`. `recycledAt` is only a marker on these rows, never a retention date.
 *
 * When its job succeeds the job reveals what it built (`revealBuiltBy`, in the transaction that writes its summary
 * audit rows); when it fails for good the rows are deleted with their attachment files (`discardBuiltBy`): they were
 * never visible, so nothing goes to the bin.
 *
 * Imports the schema, `db` and src helpers only, never a service, so TestCaseService and BulkJobService can both use it.
 */

import { and, eq, inArray, sql } from 'drizzle-orm'
import { attachmentsMetadata, auditLog, bulkJobs, folders, testCases } from '../../schema'
import { db, withNamedLock } from '../index'
import { logger } from '../logger'
import { deleteAttachmentObjectsForRows } from '../storage/attachment-objects'
import { chunk, MAX_IN_LIST } from '../utils/chunk'
import { createId } from '../utils/id'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** The values a job spreads over a case row it inserts hidden (they win over the copied row's own). */
export function buildingCaseValues(jobId: string) {
  return { isArchived: true, recycledAt: new Date(), recycledBy: null, buildingJobId: jobId }
}

/** The values a job spreads over a folder row it inserts hidden. */
export function buildingFolderValues(jobId: string) {
  return { recycledAt: new Date(), recycledBy: null, buildingJobId: jobId }
}

/**
 * Shows everything `jobId` built, in the caller's transaction (the job's last one, beside its summary audit rows).
 * Keeps `updated_at`: the rows keep their insert time. A second call is a no-op.
 *
 * BUG-548, BUG-562: also stamps `payload.revealed` on the job, in the same transaction, so the marker commits exactly
 * when the rows show: a job that has revealed its rows counts as succeeded even if it then fails for good
 * (`revealedJobEnds` in BulkJobService). In `payload`, not `progress_payload`, which every attempt rewrites whole.
 * Written once (a retry's reveal leaves the payload alone); a job id with no `bulk_jobs` row updates nothing.
 */
export async function revealBuiltBy(jobId: string, tx: Tx): Promise<{ cases: number; folders: number }> {
  const folderResult = await tx
    .update(folders)
    .set({ recycledAt: null, recycledBy: null, buildingJobId: null, updatedAt: sql`${folders.updatedAt}` })
    .where(eq(folders.buildingJobId, jobId))
  const caseResult = await tx
    .update(testCases)
    .set({
      isArchived: false,
      recycledAt: null,
      recycledBy: null,
      buildingJobId: null,
      updatedAt: sql`${testCases.updatedAt}`,
    })
    .where(eq(testCases.buildingJobId, jobId))
  await tx
    .update(bulkJobs)
    .set({ payload: sql`JSON_SET(${bulkJobs.payload}, '$.revealed', CAST('true' AS JSON))` })
    .where(and(eq(bulkJobs.id, jobId), sql`JSON_EXTRACT(${bulkJobs.payload}, '$.revealed') IS NULL`))
  return { folders: affectedRows(folderResult), cases: affectedRows(caseResult) }
}

function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
}

export type DiscardedBuild = { jobId: string; projectId: string; cases: number; folders: number; attachments: number }

/**
 * Deletes everything each job built and never revealed (a job that failed for good), with the building cases'
 * attachment rows and their objects. Steps, field values, versions, comments and requirement links cascade with
 * their case. One `case.build_discarded` audit row per project. Never throws: a failure is logged and the next job
 * goes on (as repairFailedCaseMovesOf). BUG-565: `onFailed` hears of each job whose discard failed (the orphan sweep's
 * back-off); other callers leave it out.
 */
export async function discardBuiltBy(
  jobIds: string[],
  options?: { onFailed?: (jobId: string, err: unknown) => void },
): Promise<DiscardedBuild[]> {
  const out: DiscardedBuild[] = []
  for (const jobId of [...new Set(jobIds)]) {
    try {
      out.push(...(await discardOne(jobId)))
    } catch (err) {
      logger.error('[building] discarding a failed job\'s hidden rows failed', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      })
      options?.onFailed?.(jobId, err)
    }
  }
  return out
}

/** BUG-547: how many jobs one sweep discards at most. */
const ORPHANED_BUILDS_PER_SWEEP = 20

class OrphanedBuildsBusy extends Error {}

/**
 * BUG-565: jobs whose discard failed, left out of the sweep until `until`: 1 hour after the first failure, doubling
 * with each further one up to 24 hours. A job whose discard succeeds leaves it. In process only (no migration): each
 * process learns its own list, and a restart costs one more try.
 */
const ORPHAN_BACKOFF_FIRST_MS = 60 * 60_000
const ORPHAN_BACKOFF_MAX_MS = 24 * 60 * 60_000
/** BUG-565: from this many failures on, a job's discard "keeps failing" (logged once, at error level). */
const ORPHAN_KEEPS_FAILING = 3
const orphanBackoff = new Map<string, { failures: number; until: number }>()

function noteOrphanDiscardFailed(jobId: string, err: unknown): void {
  const failures = (orphanBackoff.get(jobId)?.failures ?? 0) + 1
  const waitMs = Math.min(ORPHAN_BACKOFF_FIRST_MS * 2 ** (failures - 1), ORPHAN_BACKOFF_MAX_MS)
  orphanBackoff.set(jobId, { failures, until: Date.now() + waitMs })
  const error = err instanceof Error ? err.message : String(err)
  if (failures === 1) {
    logger.warn('[building] the orphan sweep skips a job whose discard failed for a while', { jobId, retryInMinutes: waitMs / 60_000, error })
  } else if (failures === ORPHAN_KEEPS_FAILING) {
    logger.error('[building] discarding a job\'s hidden rows keeps failing', { jobId, failures, error })
  }
}

/** BUG-565: the jobs the sweep skips now, at most MAX_IN_LIST (the query's bound NOT IN list). */
function backedOffJobIds(): string[] {
  const now = Date.now()
  const ids: string[] = []
  for (const [jobId, entry] of orphanBackoff) {
    if (entry.until > now) ids.push(jobId)
    if (ids.length >= MAX_IN_LIST) break
  }
  return ids
}

/** Specs only: forget every back-off, so specs don't leak into each other. */
export function resetOrphanedBuildBackoffForTests(): void {
  orphanBackoff.clear()
}

/**
 * BUG-547 (a failed discard of hidden rows is never retried): building rows whose job failed for good more than
 * `olderThanMinutes` ago, or whose job is gone (purged), are deleted with `discardBuiltBy`, up to 20 jobs a sweep. A
 * failed job's own discard runs right after its failure; the age keeps this sweep from racing it. Never a queued,
 * running or succeeded job's rows. Under a named lock, so two drains never discard one job together (two
 * `case.build_discarded` rows); a drain that finds it held skips quietly. The distinct ids come off the
 * `building_job_id` indexes (`tc_building_job_idx`, `folder_building_job_idx`), never a scan of the tables. Never
 * throws: the drain carries on. BUG-565: oldest first (a purged job before any failed one), and a job whose discard
 * failed is left out for a while (`orphanBackoff`), so jobs that always fail can't fill every sweep. `limit` is for
 * the specs; the drain takes 20.
 */
export async function discardOrphanedBuilds(input: { olderThanMinutes: number; limit?: number }): Promise<DiscardedBuild[]> {
  try {
    return await withNamedLock('testlane_orphaned_builds', 0, () => new OrphanedBuildsBusy(), async () => {
      const jobIds = await findOrphanedBuildJobIds(input.olderThanMinutes, backedOffJobIds(), input.limit)
      if (jobIds.length === 0) return []
      logger.warn('[building] discarding hidden rows a failed or purged job left', { jobIds })
      const failed = new Set<string>()
      const out = await discardBuiltBy(jobIds, {
        onFailed: (jobId, err) => {
          failed.add(jobId)
          noteOrphanDiscardFailed(jobId, err)
        },
      })
      for (const jobId of jobIds) if (!failed.has(jobId)) orphanBackoff.delete(jobId)
      return out
    })
  } catch (err) {
    if (err instanceof OrphanedBuildsBusy) return []
    logger.error('[building] the orphaned-build sweep failed', { error: err instanceof Error ? err.message : String(err) })
    return []
  }
}

/**
 * BUG-547: the sweep's query (exported for the spec's EXPLAIN). BUG-565: oldest first (a purged job, with no row, before
 * any failed one; then by id for a stable order), leaving out `skipJobIds` (a bound list), so the limit fills with
 * other jobs.
 */
export function orphanedBuildJobIdsQuery(olderThanMinutes: number, skipJobIds: string[] = [], limit = ORPHANED_BUILDS_PER_SWEEP) {
  const minutes = Math.max(0, Math.floor(olderThanMinutes))
  const take = Math.min(Math.max(1, Math.floor(limit)), ORPHANED_BUILDS_PER_SWEEP)
  const skip = skipJobIds.slice(0, MAX_IN_LIST)
  return sql`
    SELECT ids.job_id AS jobId
      FROM (
        SELECT DISTINCT building_job_id AS job_id FROM test_cases WHERE building_job_id IS NOT NULL
        UNION
        SELECT DISTINCT building_job_id AS job_id FROM folders WHERE building_job_id IS NOT NULL
      ) ids
      LEFT JOIN bulk_jobs j ON j.id = ids.job_id
     WHERE (j.id IS NULL
        OR (j.status = 'failed' AND j.finished_at < (NOW() - INTERVAL ${sql.raw(String(minutes))} MINUTE)))
       ${skip.length > 0 ? sql`AND ids.job_id NOT IN (${sql.join(skip.map((id) => sql`${id}`), sql`, `)})` : sql``}
     ORDER BY COALESCE(j.finished_at, '1970-01-01'), ids.job_id
     LIMIT ${sql.raw(String(take))}
  `
}

async function findOrphanedBuildJobIds(olderThanMinutes: number, skipJobIds: string[], limit?: number): Promise<string[]> {
  const result = await db.execute(orphanedBuildJobIdsQuery(olderThanMinutes, skipJobIds, limit))
  const rows = (Array.isArray(result) ? result[0] : result) as unknown as Array<{ jobId: string }>
  return rows.map((row) => row.jobId)
}

async function discardOne(jobId: string): Promise<DiscardedBuild[]> {
  const byProject = new Map<string, DiscardedBuild>()
  const tally = (projectId: string) => {
    let row = byProject.get(projectId)
    if (!row) {
      row = { jobId, projectId, cases: 0, folders: 0, attachments: 0 }
      byProject.set(projectId, row)
    }
    return row
  }

  // Cases a page at a time: attachment rows, then the cases; the objects after their rows are gone.
  for (;;) {
    const page = await db
      .select({ id: testCases.id, projectId: testCases.projectId })
      .from(testCases)
      .where(eq(testCases.buildingJobId, jobId))
      .limit(MAX_IN_LIST)
    if (page.length === 0) break
    const ids = page.map((row) => row.id)
    const objects = await db.transaction(async (tx) => {
      const attachments = await tx
        .select({ id: attachmentsMetadata.id, bucket: attachmentsMetadata.s3Bucket, key: attachmentsMetadata.s3Key, entityId: attachmentsMetadata.entityId })
        .from(attachmentsMetadata)
        .where(and(eq(attachmentsMetadata.entityType, 'test_case'), inArray(attachmentsMetadata.entityId, ids)))
      for (const part of chunk(attachments.map((row) => row.id), MAX_IN_LIST)) {
        await tx.delete(attachmentsMetadata).where(inArray(attachmentsMetadata.id, part))
      }
      // Only rows still building: a reveal that committed meanwhile wins.
      await tx.delete(testCases).where(and(inArray(testCases.id, ids), eq(testCases.buildingJobId, jobId)))
      const projectOf = new Map(page.map((row) => [row.id, row.projectId]))
      for (const row of page) tally(row.projectId).cases += 1
      for (const row of attachments) {
        const projectId = projectOf.get(row.entityId)
        if (projectId) tally(projectId).attachments += 1
      }
      return attachments.map((row) => ({ bucket: row.bucket, key: row.key }))
    })
    const removed = await deleteAttachmentObjectsForRows(objects)
    if (removed.failedKeys.length > 0) {
      logger.warn('[building] some attachment objects of discarded cases were not deleted', {
        jobId,
        failed: removed.failedKeys.length,
      })
    }
  }

  // Folders, deepest first: folders.parent_id is ON DELETE RESTRICT.
  const built = await db
    .select({ id: folders.id, parentId: folders.parentId, projectId: folders.projectId })
    .from(folders)
    .where(eq(folders.buildingJobId, jobId))
  if (built.length > 0) {
    const parentOf = new Map(built.map((row) => [row.id, row.parentId]))
    const depth = (id: string): number => {
      let d = 0
      let at = parentOf.get(id)
      while (at && parentOf.has(at) && d < built.length) {
        d += 1
        at = parentOf.get(at)
      }
      return d
    }
    const levels = new Map<number, string[]>()
    for (const row of built) {
      const d = depth(row.id)
      levels.set(d, [...(levels.get(d) ?? []), row.id])
    }
    for (const d of [...levels.keys()].sort((a, b) => b - a)) {
      for (const part of chunk(levels.get(d)!, MAX_IN_LIST)) {
        await db.delete(folders).where(and(inArray(folders.id, part), eq(folders.buildingJobId, jobId)))
      }
    }
    for (const row of built) tally(row.projectId).folders += 1
  }

  if (byProject.size === 0) return []
  const [job] = await db.select({ actorId: bulkJobs.actorId }).from(bulkJobs).where(eq(bulkJobs.id, jobId)).limit(1)
  const rows = [...byProject.values()]
  await db.insert(auditLog).values(
    rows.map((row) => ({
      id: createId(),
      projectId: row.projectId,
      entityType: 'project',
      entityId: row.projectId,
      action: 'case.build_discarded',
      actorId: job?.actorId ?? null,
      newValue: { cases: row.cases, folders: row.folders, attachments: row.attachments },
      metadata: { jobId },
    })),
  )
  logger.info('[building] discarded a failed job\'s hidden rows', { jobId, projects: rows })
  return rows
}
