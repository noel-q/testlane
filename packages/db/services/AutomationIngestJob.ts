/**
 * AutomationIngestJob — the `automation_ingest` background job (VF-40, D5, D6): a CI report of more than
 * AUTOMATION_SYNC_MAX_TESTS tests, up to AUTOMATION_MAX_TESTS, recorded outside the request.
 *
 * The route stores the parsed tests in `bulk_job_chunks` (500 a chunk) and answers 202. The job runs the same
 * steps as the request (AutomationIngestService) chunk by chunk: the chunk's cases, then the run (created with
 * chunk 0's cases, extended by every later chunk), then the chunk's results. A chunk is many single-item
 * transactions, not one, so it is marked `done` only after its last item returned; a retry re-runs an
 * unfinished chunk from its first item, and finding a case by its hash, adding a case already in the run and
 * re-writing a result are all safe to repeat.
 *
 * D6 (deliberate deviation from testlane-shared.mdc §1): a new run is visible once its row exists, with its
 * results arriving chunk by chunk; a job that fails for good keeps the run with the results it wrote, and
 * re-posting the same report to the same `run` completes it. BUG-318: after a few chunks the job gives the
 * drain back and is queued again.
 */

import { and, asc, eq } from 'drizzle-orm'
import { bulkJobChunks, bulkJobs, testRuns, type BulkJob } from '../schema'
import { db } from '../src/index'
import type { ParsedReport, ParsedTest } from '../src/automation/formats'
import { AUTOMATION_SYNC_MAX_TESTS } from '../src/automation/limits'
import { TerminalJobError } from '../src/bulk-jobs/terminal-error'
import { logger } from '../src/logger'
import { InsufficientPermissionsError } from '../src/rbac/assert-min-role'
import { chunk as chunkArray } from '../src/utils/chunk'
import { createId } from '../src/utils/id'
import { isBulkJobStopping } from '../src/bulk-jobs/stop'
import {
  addMissingCases,
  assertAutomationFoldersLive,
  assertCanIngest,
  assertReportSize,
  assertRunOptions,
  AutomationIngestError,
  casesForTests,
  completeAutomationRun,
  declaresAttachments,
  dropRefusedCases,
  ensureAutomationFolders,
  findOrCreateRun,
  indexTests,
  planIngest,
  runKeyOf,
  withRunKeyLock,
  writeIngestAudit,
  writeResults,
  type IngestFormat,
  type IngestPlan,
  type IngestReportInput,
  type IngestRunOptions,
  type IngestTarget,
  type IngestReportResult,
  type IngestTestError,
} from './AutomationIngestService'
import { enqueueBulkJob, markBulkJobReady } from './BulkJobService'

/** Tests per stored chunk: the request's own limit, so a chunk's run create stays on the one-transaction path. */
const TESTS_PER_CHUNK = 500
/** BUG-318: chunks (500 tests each) one dispatch records before the job gives the drain back. */
export const AUTOMATION_CHUNKS_PER_DISPATCH = 4
/** Per-test errors kept on the job, like the import's error cap. */
export const AUTOMATION_JOB_ERROR_CAP = 1000

export type AutomationIngestPayload = {
  source: string
  runName: string | null
  format: IngestFormat
  /** WI-158a: absent on a job queued before it (read as `automated` and no options). */
  target?: IngestTarget
  runOptions?: IngestRunOptions
  fields: Record<string, string>
  startedAt: string | null
  total: number
  duplicates: number
  unnamed: number
  /** Settled at enqueue, so every attempt names and times the run the same way. */
  plan: {
    title: string
    /** WI-158a: absent on a job queued before it. */
    newRunTitle?: string
    reuse: boolean
    executedAt: string
    fields: Record<string, string> | null
    environment: string | null
  }
}

type ChunkResult = {
  created: number
  existing: number
  /** `notRun` (BUG-456): absent on a chunk stored before it; read with `?? 0`. */
  results: IngestReportResult['results']
  errors: IngestTestError[]
}

/** The job's own progress, kept in `progress_payload` with the generic fields the jobs panel reads. */
export type AutomationIngestProgress = {
  phase: 'cases' | 'run' | 'results' | 'done'
  /** Tests whose chunk is done (the panel's "<processed> of <total>"); results written once done. */
  processed: number
  total: number
  created: number
  errorCount: number
  runId?: string
  runCreated?: boolean
  message?: string
  /** The finished job's summary, as the request answers it (task-02); errors capped at AUTOMATION_JOB_ERROR_CAP. */
  run?: IngestReportResult['run']
  source?: string
  format?: IngestFormat
  tests?: IngestReportResult['tests']
  cases?: IngestReportResult['cases']
  results?: IngestReportResult['results']
  testErrors?: IngestTestError[]
}

/**
 * D5: queue a large report. The caller checked the permissions and the size; the tests go into chunks of 500
 * under a job that is marked ready once they are all stored.
 */
export async function enqueueAutomationIngest(
  input: Omit<IngestReportInput, 'report'> & { report: ParsedReport },
): Promise<{ jobId: string }> {
  const { actorId, projectId, source, format, fields } = input
  // WI-158a (A12): each stored test keeps its position in the report, for `index` on its errors.
  const report = indexTests(input.report)
  await assertCanIngest(actorId, projectId)
  assertReportSize(report.tests.length)
  // WI-158a (A11): upload slots are answered by the request only, so a post with files must stay within it.
  if (declaresAttachments(report.tests)) {
    throw new AutomationIngestError(
      `The post has ${report.tests.length} results and declares attachments. Post the results with attachments in batches of ` +
        `at most ${AUTOMATION_SYNC_MAX_TESTS}, or upload them afterwards through POST /api/projects/{projectId}/attachments/uploads.`,
      'ATTACHMENTS_NEED_SMALL_POST',
    )
  }
  // WI-158a: the run options' refusals (a run that can't take cases, a key name not in fields, a milestone of
  // another project) now, not by the job.
  await assertRunOptions(input)
  // BUG-366: a post whose folder is in the Recycle Bin is refused now, not after a 202 by the job.
  if ((input.target ?? 'automated') === 'automated') await assertAutomationFoldersLive(projectId, source)
  const plan = planIngest({ ...input, report })
  const payload: AutomationIngestPayload = {
    source,
    runName: input.runName?.trim() || null,
    format,
    target: input.target ?? 'automated',
    runOptions: input.runOptions ?? {},
    fields,
    startedAt: report.startedAt?.toISOString() ?? null,
    total: report.tests.length,
    duplicates: report.duplicates,
    unnamed: report.unnamed,
    plan: { ...plan, executedAt: plan.executedAt.toISOString() },
  }
  const job = await enqueueBulkJob({ projectId, actorId, jobType: 'automation_ingest', payload, ready: false })
  for (const [chunkIndex, tests] of chunkArray(report.tests, TESTS_PER_CHUNK).entries()) {
    await db.insert(bulkJobChunks).values({ id: createId(), jobId: job.id, chunkIndex, payload: { tests } })
  }
  await markBulkJobReady(job.id, actorId, projectId)
  logger.info('[automation-ingest] queued', { projectId, jobId: job.id, source, tests: report.tests.length })
  return { jobId: job.id }
}

function readPlan(payload: AutomationIngestPayload): IngestPlan {
  return { ...payload.plan, executedAt: new Date(payload.plan.executedAt) }
}

function reviveDate(stored: unknown): Date | null | undefined {
  if (stored === undefined || stored === null || stored instanceof Date) return stored as Date | null | undefined
  const at = new Date(stored as string)
  return Number.isNaN(at.getTime()) ? null : at
}

/**
 * A stored chunk's tests: JSON keeps a test's `executedAt` (and, WI-158b, each try's) as an ISO string, so it is
 * revived here.
 */
export function readChunkTests(payload: unknown): ParsedTest[] {
  const tests = ((payload as { tests?: ParsedTest[] } | undefined)?.tests ?? []) as ParsedTest[]
  return tests.map((test) => {
    const revived: ParsedTest = { ...test, executedAt: reviveDate(test.executedAt) }
    if (revived.executedAt === undefined) delete revived.executedAt
    if (test.tries) revived.tries = test.tries.map((t) => ({ ...t, executedAt: reviveDate(t.executedAt) ?? null }))
    return revived
  })
}

function addInto(total: ChunkResult, part: ChunkResult): void {
  total.created += part.created
  total.existing += part.existing
  total.results.pass += part.results.pass
  total.results.fail += part.results.fail
  // A chunk stored before WI-158a has no `blocked`.
  total.results.blocked += part.results.blocked ?? 0
  total.results.skip += part.results.skip
  // BUG-456: a chunk stored before it has no `notRun`.
  total.results.notRun += part.results.notRun ?? 0
  total.errors = total.errors.concat(part.errors).slice(0, AUTOMATION_JOB_ERROR_CAP)
}

async function saveProgress(jobId: string, progress: AutomationIngestProgress, lastBeat: { at: number }): Promise<void> {
  lastBeat.at = Date.now()
  await db.update(bulkJobs).set({ progressPayload: progress, lockedAt: new Date() }).where(eq(bulkJobs.id, jobId))
}

/** The run this job made or reused, once it exists (`result_entity_id`, written as soon as it does). */
async function loadJobRun(runId: string | null, created: boolean): Promise<IngestReportResult['run'] | null> {
  if (!runId) return null
  const [row] = await db.select({ id: testRuns.id, runRef: testRuns.runRef, title: testRuns.title }).from(testRuns).where(eq(testRuns.id, runId)).limit(1)
  return row ? { ...row, created } : null
}

/** A refusal no retry can change ends the job at once (permissions, the project archived, an empty report). */
function asJobError(err: unknown, title: string, format: IngestFormat): Error {
  const hint =
    format === 'json'
      ? ` Re-post the same results with "run": { "title": ${JSON.stringify(title)} } to complete it.`
      : ` Re-post the same report with run=${JSON.stringify(title)} to complete it.`
  const message = `${err instanceof Error ? err.message : String(err)}${hint}`
  if (err instanceof TerminalJobError || err instanceof InsufficientPermissionsError || err instanceof AutomationIngestError) {
    return new TerminalJobError(message)
  }
  const wrapped = new Error(message)
  wrapped.name = err instanceof Error ? err.name : 'Error'
  return wrapped
}

/** The `automation_ingest` job (dispatchJob). */
export async function runAutomationIngestJob(
  row: BulkJob,
  lastBeat: { at: number },
): Promise<{ resultEntityId?: string; progress: AutomationIngestProgress; continueLater?: boolean }> {
  const payload = row.payload as AutomationIngestPayload
  const plan = readPlan(payload)
  const actorId = row.actorId ?? ''
  const { projectId } = row
  const saved = (row.progressPayload ?? {}) as Partial<AutomationIngestProgress>
  try {
    // The actor may have lost the permissions, or the project been archived, since the post.
    await assertCanIngest(actorId, projectId)

    const chunks = await db
      .select({ id: bulkJobChunks.id, chunkIndex: bulkJobChunks.chunkIndex, status: bulkJobChunks.status, result: bulkJobChunks.result })
      .from(bulkJobChunks)
      .where(eq(bulkJobChunks.jobId, row.id))
      .orderBy(asc(bulkJobChunks.chunkIndex))
    if (chunks.length === 0) throw new AutomationIngestError('The job has no stored tests.', 'EMPTY_REPORT')

    const totals: ChunkResult = { created: 0, existing: 0, results: { pass: 0, fail: 0, blocked: 0, skip: 0, notRun: 0 }, errors: [] }
    let processed = 0
    for (const c of chunks) {
      if (c.status !== 'done' || !c.result) continue
      addInto(totals, c.result as ChunkResult)
      processed += Math.min(TESTS_PER_CHUNK, payload.total - c.chunkIndex * TESTS_PER_CHUNK)
    }

    const runCreated = saved.runCreated ?? false
    let run = await loadJobRun(row.resultEntityId ?? saved.runId ?? null, runCreated)
    const progress = (phase: AutomationIngestProgress['phase']): AutomationIngestProgress => ({
      phase,
      processed,
      total: payload.total,
      created: totals.created,
      errorCount: totals.errors.length,
      ...(run ? { runId: run.id, runCreated: run.created } : {}),
      message: run ? `Recording results in ${run.runRef}` : 'Creating cases',
    })

    const target = payload.target ?? 'automated'
    const runOptions = payload.runOptions ?? {}
    // WI-158a (A8): every chunk's find-or-create or add takes the key's lock, as a request does.
    const runKey = runKeyOf({ source: payload.source, runOptions, fields: payload.fields })
    // WI-158a: target=cases never creates folders or cases.
    const folderId = target === 'automated' ? await ensureAutomationFolders(actorId, projectId, payload.source) : null
    let dispatched = 0
    for (const c of chunks) {
      if (c.status === 'done') continue
      // BUG-339: or at once, once the server is stopping.
      if (dispatched >= AUTOMATION_CHUNKS_PER_DISPATCH || isBulkJobStopping()) {
        await saveProgress(row.id, progress(run ? 'results' : 'cases'), lastBeat)
        return { ...(run ? { resultEntityId: run.id } : {}), progress: progress(run ? 'results' : 'cases'), continueLater: true }
      }
      dispatched += 1
      const [stored] = await db.select({ payload: bulkJobChunks.payload }).from(bulkJobChunks).where(eq(bulkJobChunks.id, c.id)).limit(1)
      const tests = readChunkTests(stored?.payload)

      await saveProgress(row.id, progress('cases'), lastBeat)
      const cases = await casesForTests({ actorId, projectId, source: payload.source, target, folderId, tests })
      const caseIds = [...new Set(cases.caseIdByIndex.values())]
      if (!run) {
        await saveProgress(row.id, progress('run'), lastBeat)
        const found = await findOrCreateRun({ actorId, projectId, source: payload.source, plan, caseIds, target, runOptions, runKey })
        dropRefusedCases(cases, found.refusedCaseIds, tests)
        run = found.run
        // The run id first, so a retry continues this run instead of making another.
        lastBeat.at = Date.now()
        await db
          .update(bulkJobs)
          .set({ resultEntityId: run.id, progressPayload: progress('results'), lockedAt: new Date() })
          .where(eq(bulkJobs.id, row.id))
      } else {
        const runId = run.id
        dropRefusedCases(cases, await withRunKeyLock(projectId, runKey, () => addMissingCases({ actorId, projectId, runId, caseIds })), tests)
        await saveProgress(row.id, progress('results'), lastBeat)
      }
      const written = await writeResults({
        actorId,
        projectId,
        source: payload.source,
        run,
        tests,
        caseIdByIndex: cases.caseIdByIndex,
        executedAt: plan.executedAt,
        // WI-158b (C1): every chunk of one job is one post.
        postId: row.id,
      })

      // `written` is not kept on the job (A12: up to 10,000 rows); the run's cases hold it.
      const result: ChunkResult = {
        created: cases.created,
        existing: cases.existing,
        results: written.results,
        errors: [...cases.errors, ...written.errors].slice(0, AUTOMATION_JOB_ERROR_CAP),
      }
      // Only after the chunk's last item returned (D6: a chunk is not one transaction).
      await db.update(bulkJobChunks).set({ status: 'done', result }).where(and(eq(bulkJobChunks.id, c.id), eq(bulkJobChunks.jobId, row.id)))
      addInto(totals, result)
      processed += tests.length
      await saveProgress(row.id, progress('results'), lastBeat)
    }

    if (!run) throw new Error('The run was not created.')
    // A9: run.complete closes the run after the last chunk's results.
    if (runOptions.complete) {
      const closed = await completeAutomationRun({ actorId, projectId, runId: run.id, by: 'post', source: payload.source, exceptJobId: row.id })
      run = { ...run, completed: closed.outcome === 'completed' || closed.outcome === 'alreadyClosed' }
    }
    const resultsWritten = totals.results.pass + totals.results.fail + totals.results.blocked + totals.results.skip
    const errorCount = totals.errors.length
    const summary = {
      run,
      source: payload.source,
      format: payload.format,
      tests: { total: payload.total, duplicates: payload.duplicates, unnamed: payload.unnamed },
      cases: { created: totals.created, existing: totals.existing },
      results: totals.results,
    }
    await writeIngestAudit({ actorId, projectId, summary: { ...summary, errorCount }, target })
    logger.info('[automation-ingest] done', { projectId, jobId: row.id, runId: run.id, tests: payload.total, resultsWritten, errorCount })
    return {
      resultEntityId: run.id,
      progress: {
        phase: 'done',
        processed: resultsWritten,
        total: payload.total,
        created: totals.created,
        errorCount,
        runId: run.id,
        runCreated: run.created,
        ...summary,
        testErrors: totals.errors,
      },
    }
  } catch (err) {
    throw asJobError(err, plan.title, payload.format)
  }
}

/** Sync limit, re-exported for the route: above it a report is queued. */
export function isLargeReport(testCount: number): boolean {
  return testCount > AUTOMATION_SYNC_MAX_TESTS
}
