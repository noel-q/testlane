/**
 * PRJA-4345: the `milestone_report` bulk job. One dispatch renders the whole file: a document can't be resumed in
 * another process, so a reclaimed or retried claim starts again from zero (processed reset, a new upload over the
 * same key).
 *
 * - The `milestone_reports` row holds the report's state; the job's payload only names it. The project comes from
 *   the row (checked against the job's), and the author's access is checked again before rendering.
 * - The file streams to S3 (`putObjectStream`, 8 MiB parts) from the format's renderer, fed page by page by the
 *   paged data model (./data.ts). Never a whole file in memory.
 * - Before each page: the heartbeat, the user's Stop (the row re-read) and the deploy stop (`isBulkJobStopping`).
 *   A Stop throws out of the upload's source, so `putObjectStream` aborts the multipart upload and no object is left;
 *   the report ends `cancelled` and the job `succeeded` with `progress.cancelled`. A deploy stop aborts the upload too
 *   and hands the job back (`continueLater`) for the next process.
 * - `processed` is written at most once a second.
 * - At most one milestone report renders per process: a second one dispatched meanwhile (the drain route beside the
 *   kick chain) waits for it, renewing its lease, instead of rendering beside it.
 * - The runner writes its own notifications (`export_ready`, `job_failed`); `notifyBulkJobFinished` skips this type.
 */

import { and, eq, inArray, isNull } from 'drizzle-orm'
import { bulkJobs, milestoneReports, type BulkJob, type MilestoneReport } from '../../schema'
import { isBulkJobStopping } from '../../src/bulk-jobs/stop'
import { TerminalJobError } from '../../src/bulk-jobs/terminal-error'
import { db } from '../../src/index'
import { logger } from '../../src/logger'
import { deleteObject, putObjectStream } from '../../src/storage/s3-client'
import { isS3Configured } from '../../src/storage/s3-config'
import { recordAudit } from '../AuditService'
import { createNotificationSafe } from '../NotificationService'
import { getEffectiveProjectLevel } from '../../src/rbac/assert-min-role'
import { renderMilestoneReportCsv } from './csv'
import { renderMilestoneReportDocx } from './docx'
import { renderMilestoneReportHtml } from './html'
import type { MilestoneRenderContext, MilestoneReportRenderer } from './layout'
import { renderMilestoneReportPdf } from './pdf'
import { renderMilestoneReportXlsx } from './xlsx'
import { appBaseUrl } from '../../src/app-url'
import { milestoneReportPages, prepareMilestoneReport, userNameMap } from './data'
import { MILESTONE_REPORT_FORMAT_INFO, milestoneReportCap, milestoneReportTooLargeMessage } from './formats'
import { MILESTONE_REPORT_FILE_DAYS } from './objects'
import { MilestoneReportServiceError } from './errors'

/**
 * N-BUG-79: what a user, the audit log, the bell and the job's `lastError` see when a report fails on an error the
 * runner didn't expect. The detail goes to the server log only, with the report and job IDs (as BUG-183 does for
 * routes). Known refusals (`TerminalJobError`, `MilestoneReportServiceError`) keep their own words.
 */
export const MILESTONE_REPORT_FAILED_MESSAGE =
  "The report couldn't be generated. Try again; if it fails again, use Report an issue."

/** The text a failure may show: a known refusal's own message, else the plain message above. */
function safeFailureMessage(err: unknown): string {
  if (err instanceof TerminalJobError || err instanceof MilestoneReportServiceError) return err.message
  return MILESTONE_REPORT_FAILED_MESSAGE
}
import { recordCancelledAudit, reportObjectKey, type StoredMilestoneReportConfig } from './shared'

/** The job's attempts before a failure is final (BulkJobService's BULK_JOB_MAX_ATTEMPTS; not imported: cycle). */
const MAX_ATTEMPTS = 3
const PROGRESS_WRITE_MS = 1000
const WAIT_POLL_MS = 1000

export interface MilestoneReportJobProgress {
  phase: 'done'
  milestoneReportId: string
  processed: number
  total: number
  cancelled?: boolean
  [key: string]: unknown
}

class ReportCancelled extends Error {
  constructor() {
    super('The report was stopped.')
    this.name = 'ReportCancelled'
  }
}

class ReportHandedBack extends Error {
  constructor() {
    super('The server is stopping; the report starts again in the next process.')
    this.name = 'ReportHandedBack'
  }
}

/** Each format's renderer, and whether it prints the run-level tables and audit trail (the paged data loads them). */
const RENDERERS: Record<MilestoneReport['format'], { render: MilestoneReportRenderer; withSummaries: boolean }> = {
  csv: { render: renderMilestoneReportCsv, withSummaries: false },
  xlsx: { render: renderMilestoneReportXlsx, withSummaries: false },
  html: { render: renderMilestoneReportHtml, withSummaries: true },
  pdf: { render: renderMilestoneReportPdf, withSummaries: true },
  docx: { render: renderMilestoneReportDocx, withSummaries: true },
}

// One report at a time per process; kept on globalThis like the stop flag (Next can bundle a module twice).
const slot = globalThis as unknown as { __testlaneMilestoneReportBusy?: boolean }

function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
}

async function loadRow(id: string): Promise<MilestoneReport | null> {
  const [row] = await db.select().from(milestoneReports).where(eq(milestoneReports.id, id)).limit(1)
  return row ?? null
}

function progressOf(row: Pick<MilestoneReport, 'id' | 'processed' | 'total'>, extra: Partial<MilestoneReportJobProgress> = {}): MilestoneReportJobProgress {
  return { phase: 'done', milestoneReportId: row.id, processed: row.processed, total: row.total, ...extra }
}

export async function runMilestoneReportJob(
  job: BulkJob,
  beat: () => Promise<void>,
): Promise<{ progress: MilestoneReportJobProgress; continueLater?: boolean }> {
  const reportId = String((job.payload as { milestoneReportId?: unknown }).milestoneReportId ?? '')
  const first = reportId ? await loadRow(reportId) : null
  // The row is the authority: it must exist and belong to the job's project.
  if (!first || first.projectId !== job.projectId) {
    throw new TerminalJobError('The milestone report this job renders no longer exists.')
  }
  if (first.status === 'succeeded' || first.status === 'failed' || first.status === 'cancelled') {
    // Already ended (a queued report the user stopped, or a duplicate claim): nothing to do.
    return { progress: progressOf(first, { cancelled: first.status === 'cancelled' }) }
  }
  if (first.cancelRequestedAt) return { progress: await endCancelled(first, 0) }

  // One at a time per process.
  while (slot.__testlaneMilestoneReportBusy) {
    if (isBulkJobStopping()) return { progress: progressOf(first), continueLater: true }
    await beat()
    await new Promise((r) => setTimeout(r, WAIT_POLL_MS))
  }
  slot.__testlaneMilestoneReportBusy = true
  try {
    // Re-read after waiting: the user may have stopped it meanwhile (hub review of !298).
    const current = await loadRow(first.id)
    if (!current || current.status === 'succeeded' || current.status === 'failed' || current.status === 'cancelled') {
      return { progress: progressOf(current ?? first, { cancelled: current?.status === 'cancelled' }) }
    }
    if (current.cancelRequestedAt) return { progress: await endCancelled(current, 0) }
    return await render(job, current, beat)
  } finally {
    slot.__testlaneMilestoneReportBusy = false
  }
}

async function render(
  job: BulkJob,
  first: MilestoneReport,
  beat: () => Promise<void>,
): Promise<{ progress: MilestoneReportJobProgress; continueLater?: boolean }> {
  const started = Date.now()
  let row = first
  let processed = 0
  try {
    // The author's access, again: a user demoted (or removed) since the POST gets a failed report, not a file.
    const level = row.actorId ? await getEffectiveProjectLevel(row.actorId, row.projectId) : null
    if (level === null || level > 2) throw new TerminalJobError('You no longer have access to generate this report.')
    if (!isS3Configured()) throw new TerminalJobError('Attachment storage is not configured on this server.')
    const renderer = RENDERERS[row.format]

    const config = row.config as unknown as StoredMilestoneReportConfig
    // Only a report nobody has stopped becomes running: a Stop that landed since the read wins, with its own audit row.
    const claimed = await db
      .update(milestoneReports)
      .set({ status: 'running', startedAt: new Date(), processed: 0, error: null })
      .where(
        and(
          eq(milestoneReports.id, row.id),
          inArray(milestoneReports.status, ['queued', 'running']),
          isNull(milestoneReports.cancelRequestedAt),
        ),
      )
    if (affectedRows(claimed) === 0) {
      const now = await loadRow(row.id)
      if (now && (now.status === 'queued' || now.status === 'running') && now.cancelRequestedAt) {
        return { progress: await endCancelled(now, 0) }
      }
      return { progress: progressOf(now ?? row, { cancelled: now?.status === 'cancelled' }) }
    }
    if (!row.milestoneId) throw new TerminalJobError('The milestone was deleted.')
    const prepared = await prepareMilestoneReport({
      projectId: row.projectId,
      milestoneId: row.milestoneId,
      runIds: config.runIds,
      options: config.options,
      withFolders: true,
    })
    const limit = milestoneReportCap(row.format, config.options.caseDetails)
    if (limit !== null && prepared.totalResults > limit) {
      throw new TerminalJobError(milestoneReportTooLargeMessage(row.format, prepared.totalResults, limit))
    }
    const total = prepared.totalResults
    await db.update(milestoneReports).set({ total }).where(eq(milestoneReports.id, row.id))
    row = { ...row, total }

    let lastWrite = 0
    const writeProcessed = async (force = false) => {
      const now = Date.now()
      if (!force && now - lastWrite < PROGRESS_WRITE_MS) return
      lastWrite = now
      await db.update(milestoneReports).set({ processed }).where(eq(milestoneReports.id, row.id))
    }
    // Before every page (and before a DOCX is packed): the lease, the deploy stop and the user's Stop.
    const checkpoint = async () => {
      await beat()
      if (isBulkJobStopping()) throw new ReportHandedBack()
      const [flag] = await db
        .select({ at: milestoneReports.cancelRequestedAt })
        .from(milestoneReports)
        .where(eq(milestoneReports.id, row.id))
        .limit(1)
      if (flag?.at) throw new ReportCancelled()
    }
    const pages = milestoneReportPages(prepared, config.options, {
      beforePage: checkpoint,
      onPage: async (n) => {
        processed += n
        await writeProcessed()
      },
      withSummaries: renderer.withSummaries,
    })
    const key = reportObjectKey(row)
    const info = MILESTONE_REPORT_FORMAT_INFO[row.format]
    const authorName = row.actorId ? ((await userNameMap([row.actorId])).get(row.actorId) ?? '') : ''
    const ctx: MilestoneRenderContext = {
      timeZone: config.timeZone,
      baseUrl: appBaseUrl(),
      generatedAt: new Date(started),
      generatedBy: authorName,
      checkpoint,
    }
    const bytes = await putObjectStream(key, renderer.render(prepared, pages, config.options, ctx), info.contentType)

    const finishedAt = new Date()
    const expiresAt = new Date(finishedAt.getTime() + MILESTONE_REPORT_FILE_DAYS * 86_400_000)
    // A Stop that arrived after the last page (or a report with no pages, which never checks) still wins.
    const landed = await db
      .update(milestoneReports)
      .set({ status: 'succeeded', processed, objectKey: key, byteSize: bytes, finishedAt, expiresAt, error: null })
      .where(and(eq(milestoneReports.id, row.id), eq(milestoneReports.status, 'running'), isNull(milestoneReports.cancelRequestedAt)))
    if (affectedRows(landed) === 0) {
      await deleteObject(key).catch((err) =>
        logger.warn('milestone-reports: could not delete the file of a report stopped at its end', { reportId: row.id, error: err instanceof Error ? err.message : String(err) }),
      )
      const now = await loadRow(row.id)
      if (now && (now.status === 'queued' || now.status === 'running')) return { progress: await endCancelled(now, processed) }
      return { progress: progressOf(now ?? row, { cancelled: now?.status === 'cancelled' }) }
    }
    const done = { ...row, processed, status: 'succeeded' as const }
    await recordAudit({
      orgId: row.orgId,
      projectId: row.projectId,
      entityType: 'milestone_report',
      entityId: row.id,
      action: 'milestone_report.succeeded',
      actorId: row.actorId,
      metadata: { milestoneRef: row.milestoneRef, format: row.format, fileName: row.fileName, bytes, durationMs: Date.now() - started, results: processed },
    })
    if (row.actorId) {
      await createNotificationSafe({
        userId: row.actorId,
        projectId: row.projectId,
        type: 'export_ready',
        title: `Milestone report ready: ${row.fileName}`.slice(0, 255),
        bulkJobId: job.id,
        payload: {
          milestoneReportId: row.id,
          fileName: row.fileName,
          format: row.format,
          projectKey: prepared.header.projectKey,
          expiresAt: expiresAt.toISOString(),
        },
      })
    }
    return { progress: progressOf(done) }
  } catch (err) {
    if (err instanceof ReportCancelled) {
      const now = await loadRow(row.id)
      return { progress: await endCancelled(now ?? row, processed) }
    }
    if (err instanceof ReportHandedBack) {
      // Back to the queue untouched; the next process starts it from zero.
      await db.update(milestoneReports).set({ status: 'queued', processed: 0 }).where(eq(milestoneReports.id, row.id))
      return { progress: progressOf({ ...row, processed: 0 }), continueLater: true }
    }
    const final = err instanceof TerminalJobError || job.attempts >= MAX_ATTEMPTS
    // N-BUG-79: the detail is logged here, because BulkJobService's own log line sees only the safe message below.
    logger.error('milestone-reports: render failed', {
      reportId: row.id,
      jobId: job.id,
      attempt: job.attempts,
      final,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    })
    const safe = safeFailureMessage(err)
    if (final) {
      await endFailed(row, safe, job.id)
    } else {
      // A retry starts again from zero.
      await db
        .update(milestoneReports)
        .set({ status: 'queued', processed: 0 })
        .where(and(eq(milestoneReports.id, row.id), eq(milestoneReports.status, 'running')))
    }
    // A known refusal is rethrown as it is (a TerminalJobError ends the job at once); anything else carries only the
    // safe message into the job's lastError, which the jobs panel shows.
    if (err instanceof TerminalJobError || err instanceof MilestoneReportServiceError) throw err
    throw new Error(safe, { cause: err })
  }
}

async function endCancelled(row: MilestoneReport, processed: number): Promise<MilestoneReportJobProgress> {
  const finishedAt = new Date()
  const result = await db
    .update(milestoneReports)
    .set({ status: 'cancelled', processed, finishedAt, objectKey: null })
    .where(and(eq(milestoneReports.id, row.id), inArray(milestoneReports.status, ['queued', 'running'])))
  // Only the write that ended it audits it (the cancel route audits a queued one itself).
  if (affectedRows(result) > 0) await recordCancelledAudit(row, processed, row.total)
  return progressOf({ ...row, processed }, { cancelled: true })
}

/** The report's final failure: its row, the audit row and the bell's `job_failed`. `message` is safe text only (N-BUG-79). */
async function endFailed(row: MilestoneReport, message: string, jobId: string | null): Promise<void> {
  const error = message.slice(0, 500)
  const result = await db
    .update(milestoneReports)
    .set({ status: 'failed', error, finishedAt: new Date(), objectKey: null })
    .where(and(eq(milestoneReports.id, row.id), inArray(milestoneReports.status, ['queued', 'running'])))
  if (affectedRows(result) === 0) return
  await recordAudit({
    orgId: row.orgId,
    projectId: row.projectId,
    entityType: 'milestone_report',
    entityId: row.id,
    action: 'milestone_report.failed',
    actorId: row.actorId,
    metadata: { milestoneRef: row.milestoneRef, format: row.format, fileName: row.fileName, error },
  })
  if (row.actorId) {
    await createNotificationSafe({
      userId: row.actorId,
      projectId: row.projectId,
      type: 'job_failed',
      title: `Milestone report ${row.milestoneRef} failed`.slice(0, 255),
      ...(jobId ? { bulkJobId: jobId } : {}),
      payload: { milestoneReportId: row.id, error: message.slice(0, 300) },
    })
  }
}

/**
 * BulkJobService's final-failure hook: a `milestone_report` job that failed for good without its runner ending the
 * report (its lease expired on the last attempt: the process died) fails its report here. Never throws.
 */
export async function failMilestoneReportsOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const jobs = await db
      .select({ id: bulkJobs.id, payload: bulkJobs.payload, lastError: bulkJobs.lastError })
      .from(bulkJobs)
      .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'milestone_report'), eq(bulkJobs.status, 'failed')))
    for (const job of jobs) {
      const id = String((job.payload as { milestoneReportId?: unknown }).milestoneReportId ?? '')
      const row = id ? await loadRow(id) : null
      if (!row || (row.status !== 'queued' && row.status !== 'running')) continue
      // N-BUG-79: the job's lastError stays in the server log; the report shows the plain message.
      logger.error('milestone-reports: job failed without its runner ending the report', {
        reportId: row.id,
        jobId: job.id,
        error: job.lastError,
      })
      await endFailed(row, MILESTONE_REPORT_FAILED_MESSAGE, job.id)
    }
  } catch (err) {
    logger.error('milestone-reports: could not fail the reports of failed jobs', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
