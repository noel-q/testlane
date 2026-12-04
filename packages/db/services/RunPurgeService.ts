/**
 * RunPurgeService — the `run_purge` background job (G7, purge redesign, D-a).
 *
 * With ALLOW_TRUE_PURGE, a Super Admin's purge of a run with 1,000 or more run
 * cases doesn't delete inline: purgeRunNow queues this job and answers at once.
 * While the job runs the run stays in the bin, hidden from it and refused
 * everywhere (assertRunNotBuilding answers RUN_PURGING, listRunsInRecycleBin
 * leaves it out), keyed on `bulk_jobs.result_entity_id`. The job deletes the
 * run's run cases page by page (one transaction each, last results recomputed,
 * attachment objects deleted after each commit), then the run row. A job that
 * fails for good leaves the run in the bin with what is left, restorable and
 * purgeable again, and writes `run.purge_failed`. Modelled on WI-102's
 * `project_delete` job (ProjectDeleteService.ts).
 */

import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm'
import { bulkJobs, testRunCases, testRuns, type BulkJob } from '../schema'
import { db } from '../src/index'
import { TerminalJobError } from '../src/bulk-jobs/terminal-error'
import { JobInProgressError } from '../src/bulk-jobs/job-guard'
import { logger } from '../src/logger'
import { deleteAttachmentObjectsForRows } from '../src/storage/attachment-objects'
import { MAX_IN_LIST } from '../src/utils/chunk'
import { isBulkJobStopping } from '../src/bulk-jobs/stop'
import { recordAudit } from './AuditService'
import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob, lockActiveProjectsForEnqueue } from './BulkJobService'
import { FAILED_KEYS_KEPT } from './ProjectDeleteEngine'
import { isTruePurgeEnabled, RecycleBinServiceError, RUN_BUILDING_MESSAGE, RUN_PURGING_MESSAGE } from './RecycleBinService'
import { deleteRunRow, findLiveAddToRunJob, RUN_ADDING_CASES_MESSAGE, wipeRunCases } from './TestRunService'

/**
 * A run purge of BULK_JOB_SYNC_THRESHOLD run cases or more is a job, compared as run creation
 * compares it. A function, not a constant: this module and BulkJobService import each other.
 */
export function isLargeRunPurge(caseCount: number): boolean {
  return caseCount >= BULK_JOB_SYNC_THRESHOLD
}

/** BUG-318: pages (1,000 run cases each) one dispatch deletes before the job gives the drain back. */
export const RUN_PURGE_PAGES_PER_DISPATCH = 20

export type RunPurgePayload = { runId: string; runRef: string; title: string; caseCount: number; actorId: string }

export type RunPurgeProgress = {
  runCasesDeleted: number
  attachmentRowsDeleted: number
  objectsDeleted: number
  objectsFailed: number
  failedKeys: string[]
}

/**
 * Queue the purge of a large recycled run. One transaction with the project row
 * locked `FOR SHARE` (BUG-324) and then the run row: re-checks it is still in the bin and that no create, duplicate or
 * purge job is queued or running on it, writes `run.purge_started`, and
 * inserts the job with `result_entity_id` set, so the guards find it at once.
 */
export async function enqueueRunPurge(input: {
  actorId: string
  projectId: string
  runId: string
  caseCount: number
}): Promise<{ jobId: string }> {
  const jobId = await db.transaction(async (tx) => {
    // BUG-324: the project row first, as every transaction that locks one does, then the run.
    await lockActiveProjectsForEnqueue(tx, [input.projectId])
    const [run] = await tx
      .select({ id: testRuns.id, runRef: testRuns.runRef, title: testRuns.title, recycledAt: testRuns.recycledAt })
      .from(testRuns)
      .where(and(eq(testRuns.id, input.runId), eq(testRuns.projectId, input.projectId)))
      .for('update')
    if (!run?.recycledAt) {
      throw new RecycleBinServiceError('This run is not in the recycle bin.', 'NOT_IN_RECYCLE_BIN')
    }
    const [live] = await tx
      .select({ jobType: bulkJobs.jobType })
      .from(bulkJobs)
      .where(
        and(
          eq(bulkJobs.resultEntityId, run.id),
          inArray(bulkJobs.jobType, ['run_create', 'run_duplicate', 'run_purge']),
          inArray(bulkJobs.status, ['queued', 'running']),
        ),
      )
      .limit(1)
    if (live?.jobType === 'run_purge') throw new RecycleBinServiceError(RUN_PURGING_MESSAGE, 'RUN_PURGING')
    if (live) throw new RecycleBinServiceError(RUN_BUILDING_MESSAGE, 'RUN_BUILDING')
    // BUG-365: nor an Add cases job, which still writes run cases.
    if (await findLiveAddToRunJob(input.projectId, run.id, { client: tx })) throw new JobInProgressError(RUN_ADDING_CASES_MESSAGE)
    const payload: RunPurgePayload = {
      runId: run.id,
      runRef: run.runRef,
      title: run.title,
      caseCount: input.caseCount,
      actorId: input.actorId,
    }
    const job = await enqueueBulkJob(
      { projectId: input.projectId, actorId: input.actorId, jobType: 'run_purge', payload, resultEntityId: run.id },
      tx,
    )
    await recordAudit(
      {
        projectId: input.projectId,
        entityType: 'test_run',
        entityId: run.id,
        action: 'run.purge_started',
        actorId: input.actorId,
        metadata: { runRef: run.runRef, title: run.title, caseCount: input.caseCount, jobId: job.id },
      },
      tx,
    )
    return job.id
  })
  logger.info('[run-purge] queued', { projectId: input.projectId, runId: input.runId, jobId, caseCount: input.caseCount })
  return { jobId }
}

function readProgress(row: BulkJob): RunPurgeProgress {
  const saved = (row.progressPayload as { runPurge?: RunPurgeProgress } | null)?.runPurge
  return saved ?? { runCasesDeleted: 0, attachmentRowsDeleted: 0, objectsDeleted: 0, objectsFailed: 0, failedKeys: [] }
}

/**
 * The `run_purge` job (dispatchJob). Deletes the run's run cases a page at a
 * time, then the run row. Counters come from `progress_payload`, written only
 * after a page commits, so a retry resumes from what is left and counts no page
 * twice. Never calls assertRunNotBuilding on its own run: it is the job that
 * guard would find.
 */
export async function runRunPurgeJob(row: BulkJob, lastBeat: { at: number }) {
  const payload = row.payload as RunPurgePayload
  if (!isTruePurgeEnabled()) throw new TerminalJobError('Permanent delete (ALLOW_TRUE_PURGE) is off here.')
  const [run] = await db
    .select({ id: testRuns.id, projectId: testRuns.projectId, runRef: testRuns.runRef, title: testRuns.title, recycledAt: testRuns.recycledAt })
    .from(testRuns)
    .where(and(eq(testRuns.id, payload.runId), eq(testRuns.projectId, row.projectId)))
    .limit(1)
  // A retry after the last transaction committed: nothing left to do.
  if (!run) return { phase: 'done', processed: payload.caseCount, total: payload.caseCount }
  if (!run.recycledAt) throw new TerminalJobError('The run is no longer in the Recycle Bin.')
  const progress = readProgress(row)

  let pages = 0
  for (;;) {
    const page = (
      await db
        .select({ id: testRunCases.id })
        .from(testRunCases)
        .where(eq(testRunCases.testRunId, run.id))
        .orderBy(asc(testRunCases.id))
        .limit(MAX_IN_LIST)
    ).map((r) => r.id)
    if (page.length === 0) break
    // BUG-318: after a bounded slice, with run cases still left, requeue (the last page's progress is saved).
    // BUG-339: or at once, once the server is stopping.
    if (pages >= RUN_PURGE_PAGES_PER_DISPATCH || isBulkJobStopping()) {
      return { phase: 'results', processed: progress.runCasesDeleted, total: payload.caseCount, continueLater: true as const }
    }
    pages += 1
    const wiped = await db.transaction((tx) => wipeRunCases(tx, page))
    // After the commit: a failed key is an orphan object, logged and counted, never a failure.
    const objects = await deleteAttachmentObjectsForRows(wiped.objects)
    progress.runCasesDeleted += wiped.runCaseCount
    progress.attachmentRowsDeleted += wiped.attachmentRowCount
    progress.objectsDeleted += objects.deleted
    progress.objectsFailed += objects.failedKeys.length
    progress.failedKeys = progress.failedKeys.concat(objects.failedKeys).slice(0, FAILED_KEYS_KEPT)
    // Progress and the lease, every page.
    lastBeat.at = Date.now()
    await db
      .update(bulkJobs)
      .set({
        progressPayload: {
          phase: 'results',
          processed: progress.runCasesDeleted,
          total: payload.caseCount,
          message: 'Removing results',
          runPurge: progress,
        },
        lockedAt: new Date(),
      })
      .where(eq(bulkJobs.id, row.id))
  }

  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: testRuns.id })
      .from(testRuns)
      .where(and(eq(testRuns.id, run.id), isNotNull(testRuns.recycledAt)))
      .for('update')
    if (!locked) throw new TerminalJobError('The run is no longer in the Recycle Bin.')
    await deleteRunRow(tx, run, {
      actorId: payload.actorId,
      caseCount: payload.caseCount,
      attachmentCount: progress.attachmentRowsDeleted,
      jobId: row.id,
    })
  })
  logger.info('[run-purge] run deleted', {
    projectId: run.projectId,
    runId: run.id,
    jobId: row.id,
    runCasesDeleted: progress.runCasesDeleted,
    objectsFailed: progress.objectsFailed,
  })
  return { phase: 'done', processed: payload.caseCount, total: payload.caseCount, message: 'Run deleted', runPurge: progress }
}

/**
 * Both terminal paths of the drain (its catch and the lease sweep): a
 * `run_purge` job that failed for good writes `run.purge_failed` and nothing
 * else. Once the job is `failed` the guards no longer match, so the run is back
 * in the Recycle Bin with what is left, restorable and purgeable again. Never
 * throws: logs and carries on, like the other repair hooks.
 */
export async function recordFailedRunPurgeOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const rows = await db
      .select({ id: bulkJobs.id, projectId: bulkJobs.projectId, payload: bulkJobs.payload, lastError: bulkJobs.lastError, progress: bulkJobs.progressPayload })
      .from(bulkJobs)
      .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'run_purge'), eq(bulkJobs.status, 'failed')))
    for (const job of rows) {
      const payload = job.payload as RunPurgePayload
      const progress = (job.progress as { runPurge?: RunPurgeProgress } | null)?.runPurge
      await recordAudit({
        projectId: job.projectId,
        entityType: 'test_run',
        entityId: payload.runId,
        action: 'run.purge_failed',
        actorId: payload.actorId,
        metadata: {
          runRef: payload.runRef,
          title: payload.title,
          jobId: job.id,
          error: job.lastError,
          runCasesDeleted: progress?.runCasesDeleted ?? 0,
          caseCount: payload.caseCount,
        },
      })
      logger.warn('[run-purge] failed for good; the run is back in the Recycle Bin', { jobId: job.id, runId: payload.runId })
    }
  } catch (err) {
    logger.error('bulk-jobs: could not record a failed run purge', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
