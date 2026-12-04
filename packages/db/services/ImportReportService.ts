/**
 * ImportReportService — durable per-import reports (BUG-122b).
 *
 * Every completed import attempt (success, partial, or full failure) writes
 * one `import_reports` row plus the same row-level detail the client CSV
 * export already produces. Admin → Import history lists them; a scheduled
 * route enforces hybrid retention (14-day expiry AND a stored-bytes cap).
 *
 * Size cap rationale (Riley did not pick a number; this is the one that
 * shipped): a CTMS-scale full-failure report (~125k distinct error rows) is
 * ~25–40 MB of CSV. 256 MiB keeps roughly a week of daily CTMS-scale
 * failures plus ordinary success/partial reports, without letting an
 * unbounded 14-day window grow if someone repeatedly imports a bad file.
 * Oldest-first when the cap hits before 14 days.
 */

import { and, desc, eq, inArray, lt, or, sql, type SQL } from 'drizzle-orm'
import { importReportErrors, importReports, projects, users } from '../schema'
import { db } from '../src/index'
import {
  buildImportErrorCsv,
  groupImportErrorsByRow,
  isImportWarningMessage,
  type ImportErrorRow,
} from '../src/import/error-csv'
import { logger } from '../src/logger'
import { InsufficientPermissionsError, getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { cappedCount, type CappedCount } from '../src/utils/capped-count'
import { createId } from '../src/utils/id'

export const IMPORT_REPORT_RETENTION_DAYS = 14
/**
 * 256 MiB of stored CSV bytes (uncompressed). See file header for why.
 * Overridable in cleanup for fast-forward / size-cap tests.
 */
export const IMPORT_REPORT_SIZE_CAP_BYTES = 256 * 1024 * 1024

const ERROR_INSERT_CHUNK = 200

export type ImportReportServiceErrorCode = 'INSUFFICIENT_PERMISSIONS' | 'REPORT_NOT_FOUND'

export class ImportReportServiceError extends Error {
  constructor(
    message: string,
    public readonly code: ImportReportServiceErrorCode,
  ) {
    super(message)
    this.name = 'ImportReportServiceError'
  }
}

/** `completed_with_warnings` only from a Testiny import (WI-141): the CSV path has no warnings (`outcomeOf`). */
export type ImportReportOutcome = 'success' | 'completed_with_warnings' | 'partial' | 'failed'

export interface RecordImportReportInput {
  importSessionId?: string
  projectId: string
  actorId: string | null
  jobId?: string | null
  createdCount: number
  errors: ImportErrorRow[]
  /** BUG-349: the import's own warning total (not the stored rows, which stop at 1,000); 0 when omitted (CSV). */
  warningCount?: number
  /** BUG-349: cases the import updated (a Testiny re-run); 0 when omitted (CSV, create-only). */
  updatedCount?: number
  folderCount: number
  totalSteps?: number
  fallbackRowCount?: number
  sourceRowCount?: number | null
  /** Set for an import that failed for good; otherwise derived from the counts. */
  outcome?: ImportReportOutcome
}

export interface ImportReportListRow {
  id: string
  importSessionId: string
  projectId: string
  projectName: string | null
  projectKey: string | null
  actorId: string | null
  actorName: string | null
  jobId: string | null
  outcome: ImportReportOutcome
  createdCount: number
  /** Rows with at least one error; a row of warnings only isn't counted (BUG-349). */
  errorRowCount: number
  warningCount: number
  updatedCount: number
  rawErrorCount: number
  folderCount: number
  totalSteps: number
  fallbackRowCount: number
  sourceRowCount: number | null
  reportBytes: number
  createdAt: Date
}

export interface CleanupImportReportsInput {
  now?: Date
  retentionDays?: number
  sizeCapBytes?: number
}

export interface CleanupImportReportsResult {
  expiredDeleted: number
  capDeleted: number
  remainingBytes: number
}

function outcomeOf(createdCount: number, errorRowCount: number): ImportReportOutcome {
  if (errorRowCount === 0) return 'success'
  if (createdCount > 0) return 'partial'
  return 'failed'
}

async function assertGlobalAdmin(actorId: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new InsufficientPermissionsError()
  }
  return { orgId: actor.orgId }
}

async function insertErrorRows(
  reportId: string,
  grouped: ReturnType<typeof groupImportErrorsByRow>,
): Promise<void> {
  for (let i = 0; i < grouped.length; i += ERROR_INSERT_CHUNK) {
    const slice = grouped.slice(i, i + ERROR_INSERT_CHUNK)
    await db.insert(importReportErrors).values(
      slice.map((row) => ({
        id: createId(),
        reportId,
        rowNumber: row.row,
        title: row.title ?? null,
        folder: row.folder ?? null,
        externalId: row.externalId ?? null,
        message: row.messages.join(' | '),
      })),
    )
  }
}

/**
 * Upsert one report for an import session. Idempotent on importSessionId so
 * finalize / drain retry does not duplicate. Replaces error rows in full.
 */
export async function recordImportReport(input: RecordImportReportInput): Promise<string> {
  const importSessionId = input.importSessionId ?? createId()
  const grouped = groupImportErrorsByRow(input.errors)
  const csv = buildImportErrorCsv(input.errors)
  const reportBytes = Buffer.byteLength(csv, 'utf8')
  // BUG-349: rows that need attention are the ones with an error; a row of warnings only is a warning.
  const errorRowCount = grouped.filter((row) => row.messages.some((message) => !isImportWarningMessage(message))).length
  const outcome = input.outcome ?? outcomeOf(input.createdCount, errorRowCount)
  const totals = {
    jobId: input.jobId ?? null,
    outcome,
    createdCount: input.createdCount,
    errorRowCount,
    warningCount: input.warningCount ?? 0,
    updatedCount: input.updatedCount ?? 0,
    rawErrorCount: input.errors.length,
    folderCount: input.folderCount,
    totalSteps: input.totalSteps ?? 0,
    fallbackRowCount: input.fallbackRowCount ?? 0,
    sourceRowCount: input.sourceRowCount ?? null,
    reportBytes,
  }

  const [existing] = await db
    .select({ id: importReports.id })
    .from(importReports)
    .where(eq(importReports.importSessionId, importSessionId))
    .limit(1)

  const reportId = existing?.id ?? createId()
  if (existing) {
    await db.delete(importReportErrors).where(eq(importReportErrors.reportId, reportId))
    await db.update(importReports).set(totals).where(eq(importReports.id, reportId))
  } else {
    await db.insert(importReports).values({
      id: reportId,
      importSessionId,
      projectId: input.projectId,
      actorId: input.actorId,
      ...totals,
    })
  }

  await insertErrorRows(reportId, grouped)
  return reportId
}

/** Best-effort persist — a report write must not fail an already-committed import. */
export async function recordImportReportSafe(input: RecordImportReportInput): Promise<void> {
  try {
    await recordImportReport(input)
  } catch (err) {
    logger.error('import-report: persist failed', {
      importSessionId: input.importSessionId,
      projectId: input.projectId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** The org's import reports: its projects' rows (the list and the count share it). Null when the org has no projects. */
async function importReportScope(orgId: string): Promise<SQL | null> {
  const orgProjects = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.orgId, orgId))
  const projectIds = orgProjects.map((row) => row.id)
  return projectIds.length === 0 ? null : inArray(importReports.projectId, projectIds)
}

/**
 * WI-122 — Import History's total for "1–25 of N": the list's admin check and org scope, no cursor, capped
 * at 10,000 (cappedCount). Reads no JSON column.
 */
export async function countImportReports(input: { actorId: string }): Promise<CappedCount> {
  const { orgId } = await assertGlobalAdmin(input.actorId)
  const scope = await importReportScope(orgId)
  if (!scope) return { total: 0, capped: false }
  return cappedCount(db.select({ one: sql`1` }).from(importReports).where(scope))
}

export async function listImportReports(input: {
  actorId: string
  limit?: number
  before?: Date
  beforeId?: string
}): Promise<ImportReportListRow[]> {
  const { orgId } = await assertGlobalAdmin(input.actorId)
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200)

  const scope = await importReportScope(orgId)
  if (!scope) return []

  const conditions = [scope]
  if (input.before) {
    if (input.beforeId) {
      conditions.push(
        or(
          lt(importReports.createdAt, input.before),
          and(eq(importReports.createdAt, input.before), lt(importReports.id, input.beforeId)),
        )!,
      )
    } else {
      conditions.push(lt(importReports.createdAt, input.before))
    }
  }

  const rows = await db
    .select({
      id: importReports.id,
      importSessionId: importReports.importSessionId,
      projectId: importReports.projectId,
      projectName: projects.name,
      projectKey: projects.slug,
      actorId: importReports.actorId,
      actorName: users.name,
      jobId: importReports.jobId,
      outcome: importReports.outcome,
      createdCount: importReports.createdCount,
      errorRowCount: importReports.errorRowCount,
      warningCount: importReports.warningCount,
      updatedCount: importReports.updatedCount,
      rawErrorCount: importReports.rawErrorCount,
      folderCount: importReports.folderCount,
      totalSteps: importReports.totalSteps,
      fallbackRowCount: importReports.fallbackRowCount,
      sourceRowCount: importReports.sourceRowCount,
      reportBytes: importReports.reportBytes,
      createdAt: importReports.createdAt,
    })
    .from(importReports)
    .leftJoin(projects, eq(projects.id, importReports.projectId))
    .leftJoin(users, eq(users.id, importReports.actorId))
    .where(and(...conditions))
    .orderBy(desc(importReports.createdAt), desc(importReports.id))
    .limit(limit)

  return rows
}

export async function getImportReportCsv(input: {
  actorId: string
  reportId: string
}): Promise<{ csv: string; fileName: string }> {
  const { orgId } = await assertGlobalAdmin(input.actorId)

  const [report] = await db
    .select({
      id: importReports.id,
      projectId: importReports.projectId,
      projectKey: projects.slug,
      createdAt: importReports.createdAt,
      orgId: projects.orgId,
    })
    .from(importReports)
    .leftJoin(projects, eq(projects.id, importReports.projectId))
    .where(eq(importReports.id, input.reportId))
    .limit(1)

  if (!report || report.orgId !== orgId) {
    throw new ImportReportServiceError('Import report not found.', 'REPORT_NOT_FOUND')
  }

  const errorRows = await db
    .select({
      rowNumber: importReportErrors.rowNumber,
      title: importReportErrors.title,
      folder: importReportErrors.folder,
      externalId: importReportErrors.externalId,
      message: importReportErrors.message,
    })
    .from(importReportErrors)
    .where(eq(importReportErrors.reportId, report.id))
    .orderBy(importReportErrors.rowNumber)

  const csv = buildImportErrorCsv(
    errorRows.map((row) => ({
      row: row.rowNumber,
      message: row.message,
      title: row.title ?? undefined,
      folder: row.folder ?? undefined,
      externalId: row.externalId ?? undefined,
    })),
  )
  const stamp = report.createdAt.toISOString().slice(0, 10)
  const key = report.projectKey ?? 'project'
  return { csv, fileName: `import-report-${key}-${stamp}.csv` }
}

export async function cleanupImportReports(
  input: CleanupImportReportsInput = {},
): Promise<CleanupImportReportsResult> {
  const now = input.now ?? new Date()
  const retentionDays = input.retentionDays ?? IMPORT_REPORT_RETENTION_DAYS
  const sizeCapBytes = input.sizeCapBytes ?? IMPORT_REPORT_SIZE_CAP_BYTES

  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - retentionDays)

  const expired = await db
    .select({ id: importReports.id })
    .from(importReports)
    .where(lt(importReports.createdAt, cutoff))
  const expiredIds = expired.map((row) => row.id)
  if (expiredIds.length > 0) {
    // Child rows CASCADE, but delete children first so this works even if the
    // FK was applied without ON DELETE CASCADE in a hand-run environment.
    await db.delete(importReportErrors).where(inArray(importReportErrors.reportId, expiredIds))
    await db.delete(importReports).where(inArray(importReports.id, expiredIds))
  }

  let capDeleted = 0
  const [sumRow] = await db
    .select({ total: sql<number>`COALESCE(SUM(${importReports.reportBytes}), 0)` })
    .from(importReports)
  let remainingBytes = Number(sumRow?.total ?? 0)

  while (remainingBytes > sizeCapBytes) {
    const [oldest] = await db
      .select({
        id: importReports.id,
        reportBytes: importReports.reportBytes,
      })
      .from(importReports)
      .orderBy(importReports.createdAt, importReports.id)
      .limit(1)
    if (!oldest) break
    await db.delete(importReportErrors).where(eq(importReportErrors.reportId, oldest.id))
    await db.delete(importReports).where(eq(importReports.id, oldest.id))
    remainingBytes = Math.max(0, remainingBytes - oldest.reportBytes)
    capDeleted += 1
  }

  return {
    expiredDeleted: expiredIds.length,
    capDeleted,
    remainingBytes,
  }
}
