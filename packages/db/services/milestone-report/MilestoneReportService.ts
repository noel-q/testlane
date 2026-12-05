/**
 * PRJA-4345 (Testlane: Milestone Report Generation): an Administrator or Project Administrator picks a milestone, some
 * or all of its runs, what to include, a filter and a format; the server previews the report's outline, then renders
 * it as a background job (`bulk_jobs.job_type = 'milestone_report'`, ./runner.ts) with live progress that the user
 * can stop. The file is stored in S3 for 7 days and downloaded through Testlane (a 302 to a pre-signed GET); the bell
 * says when it is ready. Every start, finish, failure, cancel and download is audited.
 *
 * Access (review, 2026-11-25): an effective project level of Project Administrator or higher
 * (`getEffectiveProjectLevel <= 2`). No access to the project at all, another org's project, a milestone, run or
 * report id from elsewhere: 404, never 403. Below Project Administrator: 403.
 */

import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import { milestoneReports, users, type MilestoneReport, type MilestoneReportFormat, type MilestoneReportStatus } from '../../schema'
import { appBaseUrl } from '../../src/app-url'
import { db } from '../../src/index'
import { getEffectiveProjectLevel } from '../../src/rbac/assert-min-role'
import { presignGet } from '../../src/storage/s3-client'
import { isS3Configured } from '../../src/storage/s3-config'
import { createId } from '../../src/utils/id'
import { recordAudit } from '../AuditService'
import { enqueueBulkJob } from '../BulkJobService'
import type { MilestoneSummaryCounts } from '../milestone-rollup'
import { caseDetailsTable, htmlEscape, makeCtx, resolveTimeZone } from '../report-print/render'
import { loadCaseDetails, loadFolderPaths } from '../report-print/run-report-data'
import { REPORT_STYLES } from '../report-print/styles'
import { resolveRunReportOptions, type PartialRunReportOptions, type RunReportData, type RunReportOptions } from '../report-print/types'
import { milestoneReportSections, type MilestoneReportSection } from './columns'
import { customFieldNames } from './csv'
import { prepareMilestoneReport, userNameMap } from './data'
import { MilestoneReportServiceError } from './errors'
import {
  MILESTONE_REPORT_FORMAT_INFO,
  milestoneReportCap,
  milestoneReportFileName,
  milestoneReportTooLargeMessage,
} from './formats'

export { MilestoneReportServiceError, MILESTONE_REPORT_ERROR_STATUS, type MilestoneReportServiceErrorCode } from './errors'
export { MILESTONE_REPORT_FORMAT_INFO } from './formats'

export { MILESTONE_REPORT_FILE_DAYS, MILESTONE_REPORT_ROW_DAYS } from './objects'
import { MILESTONE_REPORT_FILE_DAYS } from './objects'
/** Queued or running reports one user may have in one project. */
export const MILESTONE_REPORT_ACTIVE_LIMIT = 3
/** Results the preview's sample shows. */
const SAMPLE_ROWS = 10
const LIST_LIMIT_MAX = 50

// ── The API contract (N5 codes against it: internal notes) ──────────────────

export interface MilestoneReportConfig {
  milestoneId: string
  /** 1 to 500, each a qualifying run of the milestone. */
  runIds: string[]
  format: MilestoneReportFormat
  /** WI-160's run report options; missing keys take their defaults. */
  options?: PartialRunReportOptions
  /** IANA; dates print in it (default UTC). */
  timeZone?: string
}

export interface MilestoneReportView {
  id: string
  projectId: string
  milestone: { id: string | null; ref: string; title: string }
  format: MilestoneReportFormat
  status: MilestoneReportStatus
  processed: number
  total: number
  fileName: string
  byteSize: number | null
  error: string | null
  createdBy: { id: string | null; name: string }
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  expiresAt: string | null
  expired: boolean
  canCancel: boolean
  runCount: number
}

export interface MilestoneReportPreview {
  milestone: { id: string; ref: string; title: string; status: 'active' | 'closed'; startAt: string | null; dueAt: string | null }
  summary: MilestoneSummaryCounts
  runs: Array<{ id: string; ref: string; title: string; status: string; resultCount: number; filteredCount: number }>
  totals: { cases: number; results: number }
  sections: MilestoneReportSection[]
  sampleHtml: string
  capExceeded: null | { limit: number; count: number; message: string }
}

export type { StoredMilestoneReportConfig } from './shared'
export { recordCancelledAudit, reportObjectKey } from './shared'
import { recordCancelledAudit, type StoredMilestoneReportConfig } from './shared'

// ── Access ─────────────────────────────────────────────────────────────────

/** The caller's effective level in the project (0 Super Admin … 2 Project Administrator), else 404 or 403. */
export async function assertMilestoneReportAccess(actorId: string, projectId: string): Promise<number> {
  const level = await getEffectiveProjectLevel(actorId, projectId)
  if (level === null) throw new MilestoneReportServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  if (level > 2) {
    throw new MilestoneReportServiceError(
      'Only Project Administrators and above can generate milestone reports.',
      'FORBIDDEN',
    )
  }
  return level
}

function assertStorage(): void {
  if (!isS3Configured()) {
    throw new MilestoneReportServiceError(
      'Attachment storage is not configured on this server.',
      'ATTACHMENT_STORAGE_NOT_CONFIGURED',
    )
  }
}

function normaliseConfig(config: MilestoneReportConfig): { options: RunReportOptions; timeZone: string } {
  if (!MILESTONE_REPORT_FORMAT_INFO[config.format]) {
    throw new MilestoneReportServiceError(`Unknown format "${String(config.format)}".`, 'INVALID_INPUT')
  }
  return { options: resolveRunReportOptions(config.options), timeZone: resolveTimeZone(config.timeZone) }
}

function capCheck(format: MilestoneReportFormat, options: RunReportOptions, results: number) {
  const limit = milestoneReportCap(format, options.caseDetails)
  if (limit === null || results <= limit) return null
  return { limit, count: results, message: milestoneReportTooLargeMessage(format, results, limit) }
}

// ── Preview ────────────────────────────────────────────────────────────────

export async function previewMilestoneReport(input: {
  actorId: string
  projectId: string
  config: MilestoneReportConfig
}): Promise<MilestoneReportPreview> {
  await assertMilestoneReportAccess(input.actorId, input.projectId)
  const { options, timeZone } = normaliseConfig(input.config)
  const prepared = await prepareMilestoneReport({
    projectId: input.projectId,
    milestoneId: input.config.milestoneId,
    runIds: input.config.runIds,
    options,
  })
  const names = customFieldNames(prepared)

  // The sample: the first SAMPLE_ROWS results across the runs, rendered by WI-160's case renderer (its escaping).
  const ctx = makeCtx(prepared.header.projectKey, options, { timeZone, baseUrl: appBaseUrl() })
  const wantFolders = options.details.folders
  const folderPaths = wantFolders ? await loadFolderPaths(input.projectId) : new Map<string, string[]>()
  const parts: string[] = []
  let left = SAMPLE_ROWS
  for (const lr of prepared.runs) {
    if (left <= 0) break
    const page = lr.light.slice(0, left)
    if (page.length === 0) continue
    left -= page.length
    const cases = await loadCaseDetails(input.projectId, lr.run, page, options, prepared.filter.customFields)
    const data: RunReportData = {
      orgName: prepared.header.orgName,
      projectName: prepared.header.projectName,
      projectKey: prepared.header.projectKey,
      generatedAt: new Date(),
      generatedBy: '',
      run: lr.run,
      counts: lr.counts,
      cases,
      folderPaths,
      audit: null,
    }
    parts.push(`<h3 class="run-h">${htmlEscape(`${lr.run.title} (${lr.run.runRef})`)}</h3>`)
    parts.push(caseDetailsTable(data, options, ctx))
  }
  const sampleHtml = `<style>${REPORT_STYLES}</style>\n<div class="mr-sample">\n${parts.length ? parts.join('\n') : '<p class="empty">No results match this report.</p>'}\n</div>`

  return {
    milestone: {
      id: prepared.milestone.id,
      ref: prepared.milestone.ref,
      title: prepared.milestone.title,
      status: prepared.milestone.status,
      startAt: prepared.milestone.startAt?.toISOString() ?? null,
      dueAt: prepared.milestone.dueAt?.toISOString() ?? null,
    },
    summary: prepared.summary,
    runs: prepared.runs.map((lr) => ({
      id: lr.run.id,
      ref: lr.run.runRef,
      title: lr.run.title,
      status: lr.run.status,
      resultCount: lr.counts.total,
      filteredCount: lr.filteredCount,
    })),
    totals: { cases: prepared.distinctCases, results: prepared.totalResults },
    sections: milestoneReportSections(input.config.format, options, names),
    sampleHtml,
    capExceeded: capCheck(input.config.format, options, prepared.totalResults),
  }
}


// ── Views ──────────────────────────────────────────────────────────────────

type ReportRow = MilestoneReport & { actorName: string | null }

function isExpired(row: MilestoneReport, now = new Date()): boolean {
  if (row.status !== 'succeeded') return false
  return !row.objectKey || (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime())
}

function toView(row: ReportRow, caller: { actorId: string; level: number }): MilestoneReportView {
  const active = row.status === 'queued' || row.status === 'running'
  return {
    id: row.id,
    projectId: row.projectId,
    milestone: { id: row.milestoneId, ref: row.milestoneRef, title: row.milestoneTitle },
    format: row.format,
    status: row.status,
    processed: row.processed,
    total: row.total,
    fileName: row.fileName,
    byteSize: row.byteSize ?? null,
    error: row.error,
    createdBy: { id: row.actorId, name: row.actorName ?? '' },
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    expired: isExpired(row),
    canCancel: active && !row.cancelRequestedAt && (row.actorId === caller.actorId || caller.level <= 1),
    runCount: row.runCount,
  }
}

const reportColumns = {
  row: milestoneReports,
  actorName: users.name,
}

async function selectReport(projectId: string, reportId: string): Promise<ReportRow | null> {
  const [found] = await db
    .select(reportColumns)
    .from(milestoneReports)
    .leftJoin(users, eq(users.id, milestoneReports.actorId))
    .where(and(eq(milestoneReports.id, reportId), eq(milestoneReports.projectId, projectId)))
    .limit(1)
  return found ? { ...found.row, actorName: found.actorName } : null
}

async function requireReport(projectId: string, reportId: string): Promise<ReportRow> {
  const row = await selectReport(projectId, reportId)
  if (!row) throw new MilestoneReportServiceError('Report not found.', 'REPORT_NOT_FOUND')
  return row
}

// ── Start ──────────────────────────────────────────────────────────────────

export async function startMilestoneReport(input: {
  actorId: string
  projectId: string
  config: MilestoneReportConfig
}): Promise<MilestoneReportView> {
  const level = await assertMilestoneReportAccess(input.actorId, input.projectId)
  const { options, timeZone } = normaliseConfig(input.config)
  const format = input.config.format
  assertStorage()
  const prepared = await prepareMilestoneReport({
    projectId: input.projectId,
    milestoneId: input.config.milestoneId,
    runIds: input.config.runIds,
    options,
  })
  const over = capCheck(format, options, prepared.totalResults)
  if (over) throw new MilestoneReportServiceError(over.message, 'REPORT_TOO_LARGE')

  const runIds = prepared.runs.map((r) => r.run.id)
  const id = createId()
  const now = new Date()
  const fileName = milestoneReportFileName({
    projectKey: prepared.header.projectKey,
    milestoneRef: prepared.milestone.ref,
    format,
    at: now,
    timeZone,
  })
  const stored: StoredMilestoneReportConfig = { runIds, options, timeZone }

  await db.transaction(async (tx) => {
    // The limit, under a lock on the caller's active rows in this project, so two quick POSTs can't both pass it.
    const [active] = await tx
      .select({ n: sql<number>`count(*)` })
      .from(milestoneReports)
      .where(
        and(
          eq(milestoneReports.actorId, input.actorId),
          eq(milestoneReports.projectId, input.projectId),
          inArray(milestoneReports.status, ['queued', 'running']),
        ),
      )
      .for('update')
    if (Number(active?.n ?? 0) >= MILESTONE_REPORT_ACTIVE_LIMIT) {
      throw new MilestoneReportServiceError(
        `You already have ${MILESTONE_REPORT_ACTIVE_LIMIT} reports generating in this project. Wait for one to finish or stop one.`,
        'REPORT_LIMIT',
      )
    }
    const job = await enqueueBulkJob(
      { projectId: input.projectId, actorId: input.actorId, jobType: 'milestone_report', payload: { milestoneReportId: id } },
      tx,
    )
    await tx.insert(milestoneReports).values({
      id,
      orgId: prepared.header.orgId,
      projectId: input.projectId,
      milestoneId: prepared.milestone.id,
      milestoneRef: prepared.milestone.ref,
      milestoneTitle: prepared.milestone.title.slice(0, 255),
      actorId: input.actorId,
      bulkJobId: job.id,
      format,
      status: 'queued',
      config: stored as unknown as Record<string, unknown>,
      runCount: runIds.length,
      processed: 0,
      total: prepared.totalResults,
      fileName,
      contentType: MILESTONE_REPORT_FORMAT_INFO[format].contentType,
    })
    await recordAudit(
      {
        orgId: prepared.header.orgId,
        projectId: input.projectId,
        entityType: 'milestone_report',
        entityId: id,
        action: 'milestone_report.started',
        actorId: input.actorId,
        metadata: {
          milestoneRef: prepared.milestone.ref,
          milestoneTitle: prepared.milestone.title,
          format,
          fileName,
          runCount: runIds.length,
          resultCount: prepared.totalResults,
          options,
        },
      },
      tx,
    )
  })
  return toView(await requireReport(input.projectId, id), { actorId: input.actorId, level })
}

// ── Read ───────────────────────────────────────────────────────────────────

function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.getTime()}:${row.id}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): { at: Date; id: string } {
  const text = Buffer.from(cursor, 'base64url').toString('utf8')
  const m = /^(\d{1,15}):([0-9A-Za-z]{1,26})$/.exec(text)
  if (!m) throw new MilestoneReportServiceError('The cursor is not valid.', 'INVALID_INPUT')
  return { at: new Date(Number(m[1])), id: m[2]! }
}

/** Every report in the project, any author, newest first. */
export async function listMilestoneReports(input: {
  actorId: string
  projectId: string
  cursor?: string | null
  limit?: number
}): Promise<{ items: MilestoneReportView[]; nextCursor: string | null }> {
  const level = await assertMilestoneReportAccess(input.actorId, input.projectId)
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? LIST_LIMIT_MAX), 1), LIST_LIMIT_MAX)
  const after = input.cursor ? decodeCursor(input.cursor) : null
  const rows = await db
    .select(reportColumns)
    .from(milestoneReports)
    .leftJoin(users, eq(users.id, milestoneReports.actorId))
    .where(
      and(
        eq(milestoneReports.projectId, input.projectId),
        after
          ? or(
              lt(milestoneReports.createdAt, after.at),
              and(eq(milestoneReports.createdAt, after.at), lt(milestoneReports.id, after.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(milestoneReports.createdAt), desc(milestoneReports.id))
    .limit(limit + 1)
  const page = rows.slice(0, limit).map((r) => ({ ...r.row, actorName: r.actorName }))
  const caller = { actorId: input.actorId, level }
  return {
    items: page.map((r) => toView(r, caller)),
    nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!) : null,
  }
}

export async function getMilestoneReport(input: { actorId: string; projectId: string; reportId: string }): Promise<MilestoneReportView> {
  const level = await assertMilestoneReportAccess(input.actorId, input.projectId)
  return toView(await requireReport(input.projectId, input.reportId), { actorId: input.actorId, level })
}

// ── Cancel ─────────────────────────────────────────────────────────────────

/**
 * The user's Stop. A queued report is cancelled at once (its job exits on claim without work); a running one is
 * flagged and the runner stops before its next page, aborting the upload. The report's author, or an org
 * Administrator or Super Admin, may cancel; another Project Administrator gets 403.
 */
export async function cancelMilestoneReport(input: { actorId: string; projectId: string; reportId: string }): Promise<MilestoneReportView> {
  const level = await assertMilestoneReportAccess(input.actorId, input.projectId)
  const row = await requireReport(input.projectId, input.reportId)
  if (row.actorId !== input.actorId && level > 1) {
    throw new MilestoneReportServiceError("Only the report's author or an Administrator can stop it.", 'FORBIDDEN')
  }
  if (row.status !== 'queued' && row.status !== 'running') {
    throw new MilestoneReportServiceError('This report is not generating.', 'REPORT_NOT_RUNNING')
  }
  const now = new Date()
  // Queued: cancelled now. Running: flagged; the runner ends it. Both only while the status is still what we read.
  const queued = await db
    .update(milestoneReports)
    .set({ status: 'cancelled', cancelRequestedAt: now, cancelRequestedBy: input.actorId, finishedAt: now })
    .where(and(eq(milestoneReports.id, row.id), eq(milestoneReports.status, 'queued')))
  if (affected(queued) > 0) {
    await recordCancelledAudit({ ...row, cancelRequestedBy: input.actorId }, row.processed, row.total)
  } else {
    const running = await db
      .update(milestoneReports)
      .set({ cancelRequestedAt: now, cancelRequestedBy: input.actorId })
      .where(and(eq(milestoneReports.id, row.id), eq(milestoneReports.status, 'running')))
    if (affected(running) === 0) {
      throw new MilestoneReportServiceError('This report is not generating.', 'REPORT_NOT_RUNNING')
    }
  }
  return toView(await requireReport(input.projectId, input.reportId), { actorId: input.actorId, level })
}

function affected(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
}

// ── Download ───────────────────────────────────────────────────────────────

/**
 * Checks access, writes `milestone_report.downloaded`, and returns the object key, file name and the type to serve.
 * 409 REPORT_NOT_READY before success, 410 REPORT_EXPIRED once the file is gone.
 */
export async function milestoneReportDownload(input: {
  actorId: string
  projectId: string
  reportId: string
}): Promise<{ key: string; fileName: string; contentType: string }> {
  await assertMilestoneReportAccess(input.actorId, input.projectId)
  const row = await requireReport(input.projectId, input.reportId)
  if (row.status !== 'succeeded') {
    throw new MilestoneReportServiceError('This report is not ready to download.', 'REPORT_NOT_READY')
  }
  if (isExpired(row) || !row.objectKey) {
    throw new MilestoneReportServiceError(
      `This report expired: files are kept ${MILESTONE_REPORT_FILE_DAYS} days. Generate it again.`,
      'REPORT_EXPIRED',
    )
  }
  assertStorage()
  await recordAudit({
    orgId: row.orgId,
    projectId: row.projectId,
    entityType: 'milestone_report',
    entityId: row.id,
    action: 'milestone_report.downloaded',
    actorId: input.actorId,
    metadata: { milestoneRef: row.milestoneRef, format: row.format, fileName: row.fileName },
  })
  // S3 serves from its own origin without nosniff: an HTML report downloads as a file, never renders there.
  const contentType = row.format === 'html' ? 'application/octet-stream' : MILESTONE_REPORT_FORMAT_INFO[row.format].contentType
  return { key: row.objectKey, fileName: row.fileName, contentType }
}

/** The download's pre-signed GET (attachment disposition). A bearer for its expiry: never logged or stored. */
export async function milestoneReportDownloadUrl(input: { actorId: string; projectId: string; reportId: string }): Promise<string> {
  const file = await milestoneReportDownload(input)
  return presignGet(file.key, { filename: file.fileName, inline: false, servedContentType: file.contentType })
}

// ── Retention (./objects.ts: no service imports, so the project delete and the scheduler can import it) ──────

export { cleanupMilestoneReports, deleteProjectMilestoneReportObjects } from './objects'

/** Names of users by id (the runner's notification and audit lines). */
export { userNameMap }
