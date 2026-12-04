/**
 * ReportService.ts
 *
 * Server-side report/export generation (SRV-02). A report that only exists in
 * a browser cannot be emailed — this is the home SN-18's mail Phase 3 will
 * call. Input is (projectId, entry, scope, sections, format), never DemoState.
 *
 * Ports the block builders from apps/web/src/fresh/data/export-utils.ts so
 * CSV is byte-identical for the same scope (\\r\\n, quote-escaping), except a
 * run's Step-level block once its case changed after the run: the server lists
 * the run's step snapshots (BUG-200), the browser fallback the case's steps.
 *
 * Excel and PDF are not generated: excel → CSV (honest label), pdf → HTML
 * print path. Audit entry is not generated here — that export is the static
 * demo seed, and swapping it for audit_log would silently change content.
 */

import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import {
  caseComments,
  caseRequirements,
  defects,
  projects,
  requirements,
  runCaseEvents,
  runCaseStepSnapshots,
  runDefectLinks,
  runStepResults,
  testCases,
  testPlans,
  testRunCases,
  testRuns,
  users,
  type ReportShareSnapshot,
} from '../schema'
import { db } from '../src/index'
import { assertPermission } from '../src/rbac/assert-min-role'
import { chunk, forEachChunk, MAX_IN_LIST, selectInChunks } from '../src/utils/chunk'
import { createId } from '../src/utils/id'
import { notifyExportReady } from './NotificationService'
import { csvCell } from '../src/utils/csv'
import { appBaseUrl } from '../src/app-url'
import { ReportServiceError } from './report-print/errors'
import { loadPlanReportData, loadReportHeader, loadRunReportData } from './report-print/run-report-data'
import { renderPlanReport, renderRunReport, renderSummaryReport } from './report-print/render'
import { resolvePlanReportOptions, resolveRunReportOptions, type PartialRunReportOptions } from './report-print/types'
import { getReportSummary, resolveRunsInScope, type ReportScopeInput } from './ReportSummaryService'

/** WI-160: 'plan' is the test plan report, PDF only. */
export type ReportExportEntry = 'run' | 'dashboard' | 'reports' | 'plan'
/** 'excel' is no longer offered; kept only for history entries created before WI-28. */
export type ReportExportFormat = 'csv' | 'excel' | 'pdf'
export type ReportExportSection =
  | 'summary'
  | 'perCase'
  | 'stepDetail'
  | 'defects'
  | 'requirements'
  | 'auditTrail'
export type ReportArtifactKind = 'csv' | 'html'

// WI-160: in their own module so the report loader shares them; re-exported here for the routes.
export { ReportServiceError, type ReportServiceErrorCode } from './report-print/errors'

export interface GenerateExportInput {
  actorId: string
  projectId: string
  entry: ReportExportEntry
  format: ReportExportFormat
  sections: ReportExportSection[]
  scopeLabel: string
  fileStem: string
  runId?: string
  caseIds?: string[]
  /** WI-160: the run (or plan) report's options (PDF only); missing means Testiny's defaults. */
  reportOptions?: PartialRunReportOptions & { planDescription?: boolean }
  /** WI-160: the plan report's plan, and the runs of it to print (1 to 200). */
  planId?: string
  runIds?: string[]
  /** WI-160: the viewer's IANA time zone for the PDF's dates; invalid or missing means UTC. */
  timeZone?: string
  /** BUG-580: the Reports screen's scope and range (`entry: 'reports'` only); missing means every run. */
  reportScope?: ReportScopeInput
}

export interface GeneratedArtifactMeta {
  id: string
  kind: ReportArtifactKind
  fileName: string
  byteLength: number
  createdAt: string
}

export interface StoredArtifact {
  id: string
  projectId: string
  actorId: string
  kind: ReportArtifactKind
  fileName: string
  content: string
  createdAt: number
}

const ARTIFACT_TTL_MS = 30 * 60 * 1000
const artifactStore = new Map<string, StoredArtifact>()

function pruneArtifacts(now = Date.now()): void {
  for (const [id, row] of artifactStore) {
    if (now - row.createdAt > ARTIFACT_TTL_MS) artifactStore.delete(id)
  }
}

const STATUS_LABEL: Record<string, string> = {
  pass: 'Passed',
  fail: 'Failed',
  blocked: 'Blocked',
  skip: 'Skipped',
  not_run: 'Not run',
}

const DEFECT_STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  in_progress: 'In progress',
  resolved: 'Resolved',
  closed: 'Closed',
}

const REQUIREMENT_STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  approved: 'Approved',
  implemented: 'Implemented',
  obsolete: 'Obsolete',
}

function statusLabel(status: string | null | undefined): string {
  return STATUS_LABEL[status ?? 'not_run'] ?? 'Not run'
}

/** Matches `RUN_GROUP_LABELS` / `runStateGroup()` in runs-v2/types.ts.
 *  This package cannot import that web module. */
function runLifecycleLabel(status: string): string {
  if (status === 'archived') return 'Archived'
  if (status === 'sealed') return 'Closed'
  return 'Active'
}

function iso(value: Date | string | null | undefined): string {
  if (!value) return ''
  if (typeof value === 'string') return value
  return value.toISOString()
}

function htmlEscape(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

interface SectionBlock {
  title: string
  headers: string[]
  rows: unknown[][]
}

interface LoadedRun {
  id: string
  runRef: string
  title: string
  status: string
  createdAt: Date
  testPlanId: string | null
  planName: string
}

interface LoadedRunCase {
  id: string
  testRunId: string
  testCaseId: string
  snapshotCaseRef: string
  snapshotTitle: string
  /** WI-135: read by the run export (step detail); a Text case's blocks stand in for its steps. */
  snapshotTemplate?: string
  snapshotStepsText?: string | null
  snapshotExpectedResultText?: string | null
  status: string
  comment: string | null
  assignedTo: string | null
  executedBy: string | null
  executedAt: Date | null
  position: number
}

function artifactKindForChoice(choice: ReportExportFormat): ReportArtifactKind {
  return choice === 'pdf' ? 'html' : 'csv'
}

function fileExtensionForChoice(choice: ReportExportFormat): 'csv' | 'html' {
  return choice === 'pdf' ? 'html' : 'csv'
}

/** A section whose rows are already rendered to CSV or HTML lines. */
interface RenderedBlock {
  title: string
  headers: string[]
  lines: string[]
}

function rowRenderer(kind: ReportArtifactKind): (cells: unknown[]) => string {
  return kind === 'csv'
    ? (cells) => cells.map(csvCell).join(',')
    : (cells) => `<tr>${cells.map((c) => `<td>${htmlEscape(c)}</td>`).join('')}</tr>`
}

function renderBlocks(
  blocks: SectionBlock[],
  format: ReportExportFormat,
  projectName: string,
  scopeLabel: string,
): { content: string; kind: ReportArtifactKind } {
  const kind = artifactKindForChoice(format)
  const row = rowRenderer(kind)
  return assembleBlocks(
    blocks.map((b) => ({ title: b.title, headers: b.headers, lines: b.rows.map(row) })),
    kind,
    projectName,
    scopeLabel,
  )
}

/** The file: the same bytes renderBlocks always wrote, from pre-rendered lines. */
function assembleBlocks(
  blocks: RenderedBlock[],
  kind: ReportArtifactKind,
  projectName: string,
  scopeLabel: string,
): { content: string; kind: ReportArtifactKind } {
  // One flat list joined once (F1): a 70,000-case run export never holds a
  // copy per block, then one for the body, then one for the page.
  const out: string[] = []
  if (kind === 'csv') {
    blocks.forEach((b, i) => {
      if (i > 0) out.push('\r\n\r\n')
      out.push(csvCell(b.title), '\r\n', b.headers.map(csvCell).join(','))
      for (const line of b.lines) out.push('\r\n', line)
    })
    return { content: out.join(''), kind }
  }
  out.push(`<!doctype html>
<html><head><meta charset="utf-8"><title>${htmlEscape(scopeLabel)}</title>
<style>
body{font-family:-apple-system,system-ui,sans-serif;color:#0F1C2E;margin:32px;font-size:13px}
h1{font-size:20px;margin-bottom:2px}
.sub{color:#5A7089;font-size:12px;margin-bottom:20px}
h2{font-size:14px;margin:22px 0 8px}
table{border-collapse:collapse;width:100%;margin-bottom:14px}
th,td{border:1px solid #D5DEE8;padding:5px 8px;text-align:left;font-size:11.5px;vertical-align:top}
th{background:#F0F4F9}
@media print{body{margin:12mm}}
</style></head><body>
<h1>${htmlEscape(projectName)} — ${htmlEscape(scopeLabel)}</h1>
<div class="sub">Generated ${new Date().toISOString()} · Testlane frontend prototype · print this page to produce a PDF</div>
`)
  blocks.forEach((b, i) => {
    if (i > 0) out.push('\n')
    const head = `<tr>${b.headers.map((h) => `<th>${htmlEscape(h)}</th>`).join('')}</tr>`
    out.push(`<h2>${htmlEscape(b.title)}</h2>\n<table>${head}\n`)
    b.lines.forEach((line, j) => {
      if (j > 0) out.push('\n')
      out.push(line)
    })
    out.push('</table>')
  })
  out.push('\n</body></html>')
  return { content: out.join(''), kind }
}

async function assertProject(projectId: string): Promise<{ name: string }> {
  const [row] = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!row) throw new ReportServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  return { name: row.name }
}

async function loadProjectRuns(projectId: string, runId?: string): Promise<LoadedRun[]> {
  const runFilter = runId
    ? and(eq(testRuns.projectId, projectId), ne(testRuns.status, 'archived'), eq(testRuns.id, runId))
    : and(eq(testRuns.projectId, projectId), ne(testRuns.status, 'archived'))

  const runRows = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      status: testRuns.status,
      createdAt: testRuns.createdAt,
      testPlanId: testRuns.testPlanId,
    })
    .from(testRuns)
    .where(runFilter)
    .orderBy(asc(testRuns.createdAt))

  const planIds = [...new Set(runRows.map((r) => r.testPlanId).filter((id): id is string => !!id))]
  const planNames = new Map<string, string>()
  if (planIds.length > 0) {
    const plans = await db
      .select({ id: testPlans.id, title: testPlans.title })
      .from(testPlans)
      .where(inArray(testPlans.id, planIds))
    for (const p of plans) planNames.set(p.id, p.title)
  }

  return runRows.map((r) => ({
    ...r,
    planName: r.testPlanId ? (planNames.get(r.testPlanId) ?? '') : '',
  }))
}

function tally(cases: LoadedRunCase[]): {
  total: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
} {
  const out = { total: cases.length, passed: 0, failed: 0, blocked: 0, skipped: 0, notRun: 0 }
  for (const c of cases) {
    if (c.status === 'pass') out.passed += 1
    else if (c.status === 'fail') out.failed += 1
    else if (c.status === 'blocked') out.blocked += 1
    else if (c.status === 'skip') out.skipped += 1
    else out.notRun += 1
  }
  return out
}

type RunTally = ReturnType<typeof tally>

/**
 * The same counts as tally(), per run, counted by SQL (F1): a dashboard or
 * reports export over runs of 70,000 cases never loads their rows.
 */
async function loadRunTallies(runIds: string[]): Promise<Map<string, RunTally>> {
  const out = new Map<string, RunTally>()
  await forEachChunk(runIds, async (part) => {
    const rows = await db
      .select({ testRunId: testRunCases.testRunId, status: testRunCases.status, n: sql<number>`count(*)` })
      .from(testRunCases)
      .where(inArray(testRunCases.testRunId, part))
      .groupBy(testRunCases.testRunId, testRunCases.status)
    for (const row of rows) {
      const t = out.get(row.testRunId) ?? { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0, notRun: 0 }
      const n = Number(row.n)
      t.total += n
      if (row.status === 'pass') t.passed += n
      else if (row.status === 'fail') t.failed += n
      else if (row.status === 'blocked') t.blocked += n
      else if (row.status === 'skip') t.skipped += n
      else t.notRun += n
      out.set(row.testRunId, t)
    }
  })
  return out
}

function dashboardSectionBlocks(
  runs: LoadedRun[],
  talliesByRun: Map<string, RunTally>,
): SectionBlock[] {
  return [
    {
      title: 'Project run summary',
      headers: [
        'Run',
        'Name',
        'Plan',
        'Status',
        'Cases',
        'Passed',
        'Failed',
        'Blocked',
        'Skipped',
        'Not run',
      ],
      rows: runs.map((r) => {
        const s = talliesByRun.get(r.id) ?? tally([])
        return [
          r.runRef,
          r.title,
          r.planName,
          runLifecycleLabel(r.status),
          s.total,
          s.passed,
          s.failed,
          s.blocked,
          s.skipped,
          s.notRun,
        ]
      }),
    },
  ]
}

/**
 * A run export (F1): the run's cases a page of MAX_IN_LIST at a time, each
 * page loading only its own cases, steps, comments, results and links and
 * rendering its rows to lines straight away. A 70,000-case run never holds
 * every step or link at once, and no statement binds more than one page of
 * ids. Rows, their order and every value are the same as before, except that
 * the Step-level block lists the run's step snapshots with their results
 * (BUG-200), not the case's current steps.
 */
async function renderRunExport(input: {
  projectId: string
  run: LoadedRun
  sections: Set<string>
  scopedCaseIds: string[] | undefined
  kind: ReportArtifactKind
}): Promise<RenderedBlock[]> {
  const { projectId, run, sections: include } = input
  const row = rowRenderer(input.kind)
  const scopedIds = input.scopedCaseIds ? new Set(input.scopedCaseIds) : null
  const blocks: RenderedBlock[] = []

  const userNames = new Map<string, string>()
  const looked = new Set<string>()
  const ensureNames = async (ids: Iterable<string | null | undefined>) => {
    const missing = [...new Set([...ids].filter((id): id is string => !!id && !looked.has(id)))]
    if (missing.length === 0) return
    for (const id of missing) looked.add(id)
    const rows = await selectInChunks(missing, (part) =>
      db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, part)),
    )
    for (const r of rows) userNames.set(r.id, r.name)
  }

  if (include.has('summary')) {
    const s = (await loadRunTallies([run.id])).get(run.id) ?? tally([])
    blocks.push({
      title: 'Run summary',
      headers: ['Field', 'Value'],
      lines: [
        ['Run', `${run.runRef} ${run.title}`],
        ['Plan', run.planName || '—'],
        ['Created', iso(run.createdAt)],
        ['Status', runLifecycleLabel(run.status)],
        ['Cases', s.total],
        ['Passed', s.passed],
        ['Failed', s.failed],
        ['Blocked', s.blocked],
        ['Skipped', s.skipped],
        ['Not run', s.notRun],
      ].map(row),
    })
  }

  const perCase: string[] = []
  const stepDetail: string[] = []
  const defectLines: string[] = []
  const requirementLines: string[] = []
  const wantsRows = ['perCase', 'stepDetail', 'defects', 'requirements'].some((x) => include.has(x))

  const [projectDefects, projectRequirements] = await Promise.all([
    include.has('defects')
      ? db
          .select({ id: defects.id, defectRef: defects.defectRef, title: defects.title, status: defects.status })
          .from(defects)
          .where(eq(defects.projectId, projectId))
      : Promise.resolve([]),
    include.has('requirements')
      ? db
          .select({
            id: requirements.id,
            requirementRef: requirements.requirementRef,
            title: requirements.title,
            status: requirements.status,
          })
          .from(requirements)
          .where(eq(requirements.projectId, projectId))
      : Promise.resolve([]),
  ])
  const defectById = new Map(projectDefects.map((d) => [d.id, d]))
  const reqById = new Map(projectRequirements.map((r) => [r.id, r]))

  // The run's own rows are loaded once, in order (one query by run id, no
  // sort per page); everything they point at is loaded a page at a time.
  const runCases: LoadedRunCase[] = wantsRows
    ? await db
        .select({
          id: testRunCases.id,
          testRunId: testRunCases.testRunId,
          testCaseId: testRunCases.testCaseId,
          snapshotCaseRef: testRunCases.snapshotCaseRef,
          snapshotTitle: testRunCases.snapshotTitle,
          snapshotTemplate: testRunCases.snapshotTemplate,
          snapshotStepsText: testRunCases.snapshotStepsText,
          snapshotExpectedResultText: testRunCases.snapshotExpectedResultText,
          status: testRunCases.status,
          comment: testRunCases.comment,
          assignedTo: testRunCases.assignedTo,
          executedBy: testRunCases.executedBy,
          executedAt: testRunCases.executedAt,
          position: testRunCases.position,
        })
        .from(testRunCases)
        .where(eq(testRunCases.testRunId, run.id))
        .orderBy(asc(testRunCases.position), asc(testRunCases.id))
    : []
  for (const page of chunk(runCases, MAX_IN_LIST)) {
    const scoped = scopedIds ? page.filter((c) => scopedIds.has(c.testCaseId)) : page
    if (scoped.length === 0) continue
    const caseIds = [...new Set(scoped.map((c) => c.testCaseId))]
    const trcIds = scoped.map((c) => c.id)

    const [liveRows, commentRows, snapRows, resultRows, defectLinkRows, reqLinkRows] = await Promise.all([
      db
        .select({ id: testCases.id, caseRef: testCases.caseRef, title: testCases.title, assignedTo: testCases.assignedTo })
        .from(testCases)
        .where(inArray(testCases.id, caseIds)),
      include.has('stepDetail')
        ? db
            .select({
              testCaseStepId: caseComments.testCaseStepId,
              authorId: caseComments.authorId,
              body: caseComments.body,
            })
            .from(caseComments)
            .where(inArray(caseComments.testCaseId, caseIds))
            .orderBy(caseComments.testCaseId, caseComments.id)
        : Promise.resolve([]),
      include.has('stepDetail')
        ? db
            .select({
              id: runCaseStepSnapshots.id,
              testRunCaseId: runCaseStepSnapshots.testRunCaseId,
              position: runCaseStepSnapshots.position,
              action: runCaseStepSnapshots.action,
              expectedResult: runCaseStepSnapshots.expectedResult,
              originalStepId: runCaseStepSnapshots.originalStepId,
            })
            .from(runCaseStepSnapshots)
            .where(inArray(runCaseStepSnapshots.testRunCaseId, trcIds))
            .orderBy(runCaseStepSnapshots.testRunCaseId, runCaseStepSnapshots.position)
        : Promise.resolve([]),
      include.has('stepDetail')
        ? db
            .select({
              testRunCaseId: runStepResults.testRunCaseId,
              stepSnapshotId: runStepResults.stepSnapshotId,
              status: runStepResults.status,
            })
            .from(runStepResults)
            .where(inArray(runStepResults.testRunCaseId, trcIds))
            .orderBy(runStepResults.testRunCaseId, runStepResults.id)
        : Promise.resolve([]),
      include.has('defects')
        ? db
            .select({
              testRunCaseId: runDefectLinks.testRunCaseId,
              defectRef: runDefectLinks.defectRef,
              defectId: runDefectLinks.defectId,
            })
            .from(runDefectLinks)
            // BUG-185: only links that are still linked.
            .where(and(inArray(runDefectLinks.testRunCaseId, trcIds), isNull(runDefectLinks.unlinkedAt)))
            .orderBy(runDefectLinks.testRunCaseId, runDefectLinks.id)
        : Promise.resolve([]),
      include.has('requirements')
        ? db
            .select({ testCaseId: caseRequirements.testCaseId, requirementId: caseRequirements.requirementId })
            .from(caseRequirements)
            .where(inArray(caseRequirements.testCaseId, caseIds))
            .orderBy(caseRequirements.testCaseId, caseRequirements.requirementId)
        : Promise.resolve([]),
    ])
    await ensureNames([
      ...liveRows.map((c) => c.assignedTo),
      ...scoped.map((c) => c.assignedTo),
      ...scoped.map((c) => c.executedBy),
      ...commentRows.map((c) => c.authorId),
    ])

    const liveCases = new Map(
      liveRows.map((c) => [
        c.id,
        { caseRef: c.caseRef, title: c.title, assigneeName: c.assignedTo ? (userNames.get(c.assignedTo) ?? '') : '' },
      ]),
    )

    if (include.has('perCase')) {
      for (const c of scoped) {
        const live = liveCases.get(c.testCaseId)
        const assignee = (c.assignedTo ? userNames.get(c.assignedTo) : undefined) ?? live?.assigneeName ?? ''
        perCase.push(
          row([
            live?.caseRef ?? c.snapshotCaseRef,
            live?.title ?? c.snapshotTitle,
            statusLabel(c.status),
            assignee,
            c.executedBy ? (userNames.get(c.executedBy) ?? '') : '',
            iso(c.executedAt),
            c.comment ?? '',
          ]),
        )
      }
    }

    // BUG-200: the block lists the run's step snapshots, not the case's current steps, so a run's
    // export doesn't change when its case is edited or re-imported. Results are keyed by snapshot;
    // the case's step comments are found through the snapshot's link to the live step, if any.
    if (include.has('stepDetail')) {
      const commentsByStep = new Map<string, string[]>()
      for (const cm of commentRows) {
        if (!cm.testCaseStepId) continue
        const list = commentsByStep.get(cm.testCaseStepId) ?? []
        const author = cm.authorId ? (userNames.get(cm.authorId) ?? 'Unknown') : 'Unknown'
        list.push(`${author}: ${cm.body}`)
        commentsByStep.set(cm.testCaseStepId, list)
      }
      const snapshotsByTrc = new Map<string, typeof snapRows>()
      for (const snap of snapRows) {
        const list = snapshotsByTrc.get(snap.testRunCaseId) ?? []
        list.push(snap)
        snapshotsByTrc.set(snap.testRunCaseId, list)
      }
      const resultBySnapshot = new Map(resultRows.map((r) => [r.stepSnapshotId, r.status]))
      for (const c of scoped) {
        const live = liveCases.get(c.testCaseId)
        ;(snapshotsByTrc.get(c.id) ?? []).forEach((snap, i) => {
          stepDetail.push(
            row([
              live?.caseRef ?? c.snapshotCaseRef,
              `Step ${i + 1}`,
              snap.action,
              snap.expectedResult ?? '',
              statusLabel(resultBySnapshot.get(snap.id) ?? 'not_run'),
              (snap.originalStepId ? (commentsByStep.get(snap.originalStepId) ?? []) : []).join(' | '),
            ]),
          )
        })
        // WI-135: a Text case has no step snapshots; its two snapshotted blocks are one row, with the case result.
        if (c.snapshotTemplate === 'text') {
          stepDetail.push(
            row([
              live?.caseRef ?? c.snapshotCaseRef,
              'Text',
              c.snapshotStepsText ?? '',
              c.snapshotExpectedResultText ?? '',
              statusLabel(c.status),
              '',
            ]),
          )
        }
      }
    }

    if (include.has('defects')) {
      const byTrc = new Map<string, typeof defectLinkRows>()
      for (const link of defectLinkRows) {
        const list = byTrc.get(link.testRunCaseId) ?? []
        list.push(link)
        byTrc.set(link.testRunCaseId, list)
      }
      for (const c of scoped) {
        const live = liveCases.get(c.testCaseId)
        for (const link of byTrc.get(c.id) ?? []) {
          const d = link.defectId ? defectById.get(link.defectId) : undefined
          defectLines.push(
            row([
              live?.caseRef ?? c.snapshotCaseRef,
              d?.defectRef ?? link.defectRef,
              d?.title ?? '(external/legacy reference)',
              d ? (DEFECT_STATUS_LABEL[d.status] ?? d.status) : '',
            ]),
          )
        }
      }
    }

    if (include.has('requirements')) {
      const byCase = new Map<string, typeof reqLinkRows>()
      for (const link of reqLinkRows) {
        const list = byCase.get(link.testCaseId) ?? []
        list.push(link)
        byCase.set(link.testCaseId, list)
      }
      for (const c of scoped) {
        const live = liveCases.get(c.testCaseId)
        if (!live) continue
        for (const link of byCase.get(c.testCaseId) ?? []) {
          const req = reqById.get(link.requirementId)
          requirementLines.push(
            row([
              live.caseRef,
              req?.requirementRef ?? link.requirementId,
              req?.title ?? '(unknown requirement)',
              req ? (REQUIREMENT_STATUS_LABEL[req.status] ?? req.status) : '',
            ]),
          )
        }
      }
    }
  }

  if (include.has('perCase')) {
    blocks.push({
      title: 'Per-case results',
      headers: ['Case', 'Title', 'Result', 'Assignee', 'Tested by', 'Tested at', 'Notes'],
      lines: perCase,
    })
  }
  if (include.has('stepDetail')) {
    blocks.push({
      title: 'Step-level detail & comments',
      headers: ['Case', 'Step', 'Action', 'Expected', 'Result', 'Comments'],
      lines: stepDetail,
    })
  }
  if (include.has('defects')) {
    blocks.push({ title: 'Linked defects', headers: ['Case', 'Defect', 'Title', 'Status'], lines: defectLines })
  }
  if (include.has('requirements')) {
    blocks.push({
      title: 'Requirements traceability',
      headers: ['Case', 'Requirement', 'Title', 'Status'],
      lines: requirementLines,
    })
  }

  if (include.has('auditTrail')) {
    // Every event of the run (not only the scoped cases), oldest first, read
    // by run id; ties in `at` in a fixed order (they had none before).
    const events = await db
      .select({
        at: runCaseEvents.at,
        actorId: runCaseEvents.actorId,
        event: runCaseEvents.event,
        fromStatus: runCaseEvents.fromStatus,
        toStatus: runCaseEvents.toStatus,
        testCaseId: testRunCases.testCaseId,
        snapshotCaseRef: testRunCases.snapshotCaseRef,
        liveCaseRef: testCases.caseRef,
      })
      .from(runCaseEvents)
      .innerJoin(testRunCases, eq(testRunCases.id, runCaseEvents.testRunCaseId))
      .leftJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
      .where(eq(testRunCases.testRunId, run.id))
      .orderBy(asc(runCaseEvents.at), asc(runCaseEvents.testRunCaseId), asc(runCaseEvents.id))
    await ensureNames(events.map((e) => e.actorId))
    blocks.push({
      title: 'Audit trail for this run',
      headers: ['At', 'By', 'Case', 'From', 'To', 'Event'],
      lines: events.map((e) =>
        row([
          iso(e.at),
          e.actorId ? (userNames.get(e.actorId) ?? 'Unknown') : 'Unknown',
          e.liveCaseRef ?? e.snapshotCaseRef ?? e.testCaseId,
          e.fromStatus ? statusLabel(e.fromStatus) : 'Not run',
          e.toStatus ? statusLabel(e.toStatus) : 'Not run',
          e.event === 'created' ? 'created' : 'result',
        ]),
      ),
    })
  }

  return blocks
}

export async function generateExport(input: GenerateExportInput): Promise<GeneratedArtifactMeta> {
  const { actorId, projectId, entry, format, sections, scopeLabel, fileStem, runId, caseIds, timeZone } = input
  if (entry === 'run' && !runId) {
    throw new ReportServiceError('runId is required for a run export.', 'INVALID_INPUT')
  }

  if (entry === 'plan' && format !== 'pdf') {
    throw new ReportServiceError('A test plan report is a PDF report only.', 'INVALID_INPUT')
  }
  if (entry === 'plan' && (!input.planId || !input.runIds || input.runIds.length === 0 || input.runIds.length > 200)) {
    throw new ReportServiceError('A test plan report needs planId and 1 to 200 runIds.', 'INVALID_INPUT')
  }

  const project = await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'view')

  if (entry === 'plan') {
    // WI-160: the plan's chosen Active and Closed runs, one document, oldest run first.
    const options = resolvePlanReportOptions(input.reportOptions)
    const data = await loadPlanReportData({ projectId, actorId, planId: input.planId!, runIds: input.runIds!, options })
    const content = renderPlanReport(data, options, { timeZone: timeZone ?? 'UTC', baseUrl: appBaseUrl() })
    return storeArtifact({ actorId, projectId, kind: 'html', fileName: `${fileStem}.html`, content })
  }

  // BUG-580: a Reports export prints the runs its report counts (scope and range), oldest first; an older client
  // that sends no scope gets every run, as before. The Dashboard export stays the whole project.
  const runs: LoadedRun[] =
    entry === 'reports' && input.reportScope
      ? (await resolveRunsInScope(projectId, input.reportScope)).runs
      : await loadProjectRuns(projectId, entry === 'run' ? runId : undefined)
  if (entry === 'run' && runs.length === 0) {
    throw new ReportServiceError('Test run not found.', 'RUN_NOT_FOUND')
  }

  const chosen = new Set(sections.length > 0 ? sections : ['summary'])
  const kindForFormat = artifactKindForChoice(format)
  let content: string
  let kind: ReportArtifactKind
  if (format === 'pdf') {
    // WI-160: the PDF is a print document in Testiny's layout; a run's PDF ignores `sections`.
    const render = { timeZone: timeZone ?? 'UTC', baseUrl: appBaseUrl() }
    kind = 'html'
    if (entry === 'run') {
      const options = resolveRunReportOptions(input.reportOptions)
      const data = await loadRunReportData({ projectId, actorId, runId: runs[0].id, options, scopedCaseIds: caseIds })
      content = renderRunReport(data, options, render)
    } else {
      const header = await loadReportHeader(projectId, actorId)
      const [table] = dashboardSectionBlocks(runs, await loadRunTallies(runs.map((r) => r.id)))
      content = renderSummaryReport(
        {
          orgName: header.orgName,
          projectName: project.name,
          scopeLabel,
          generatedAt: new Date(),
          generatedBy: header.generatedBy,
          table: table!,
        },
        render,
      )
    }
  } else {
    // F1: a run export renders a page of cases at a time; the dashboard and
    // reports exports need only per-run counts.
    ;({ content, kind } =
      entry === 'run'
        ? assembleBlocks(
            await renderRunExport({ projectId, run: runs[0], sections: chosen, scopedCaseIds: caseIds, kind: kindForFormat }),
            kindForFormat,
            project.name,
            scopeLabel,
          )
        : renderBlocks(
            dashboardSectionBlocks(runs, await loadRunTallies(runs.map((r) => r.id))),
            format,
            project.name,
            scopeLabel,
          ))
  }
  return storeArtifact({ actorId, projectId, kind, fileName: `${fileStem}.${fileExtensionForChoice(format)}`, content })
}

async function storeArtifact(input: {
  actorId: string
  projectId: string
  kind: ReportArtifactKind
  fileName: string
  content: string
}): Promise<GeneratedArtifactMeta> {
  const { actorId, projectId, kind, fileName, content } = input
  pruneArtifacts()
  const id = createId()
  const createdAt = Date.now()
  artifactStore.set(id, {
    id,
    projectId,
    actorId,
    kind,
    fileName,
    content,
    createdAt,
  })
  // F8: a record with a short-lived Download; never fails the export.
  await notifyExportReady({ actorId, projectId, fileName, artifactId: id })

  return {
    id,
    kind,
    fileName,
    byteLength: Buffer.byteLength(content, 'utf8'),
    createdAt: new Date(createdAt).toISOString(),
  }
}

export async function getExportArtifact(
  actorId: string,
  projectId: string,
  artifactId: string,
): Promise<StoredArtifact> {
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'view')
  pruneArtifacts()
  const row = artifactStore.get(artifactId)
  if (!row || row.projectId !== projectId) {
    throw new ReportServiceError('Export artifact not found or expired.', 'ARTIFACT_NOT_FOUND')
  }
  return row
}

/**
 * The share link's frozen snapshot (WI-44), built from the Reports summary (WI-133): SQL counts over every run in
 * scope, so a shared report and the Reports screen agree. The stored shape (`ReportShareSnapshot`) is unchanged, so
 * shares made before stay readable. A plan or run outside the project is 404.
 */
export async function computeReportShareSnapshot(input: {
  actorId: string
  projectId: string
  title: string
  scopeType: string
  scopeId?: string | null
  rangeRuns: number
  compare: boolean
}): Promise<ReportShareSnapshot> {
  const summary = await getReportSummary(
    input.actorId,
    input.projectId,
    { scopeType: input.scopeType, scopeId: input.scopeId, rangeRuns: input.rangeRuns },
    { requirements: false },
  )
  const { kpis, effectiveness } = summary
  return {
    projectName: summary.projectName,
    title: input.title,
    scopeLabel: `${summary.scopeLabel}${input.compare ? ' · compare on' : ''}`,
    kpis: {
      passRate: kpis.passRate,
      runCoveragePct: kpis.runCoveragePct,
      coveredCaseCount: kpis.coveredCaseCount,
      totalCaseCount: kpis.totalCaseCount,
      openFailures: kpis.openFailures,
      blocked: kpis.blocked,
      executedCount: kpis.executedCount,
      passedCount: kpis.passedCount,
    },
    runs: summary.runs.map((r) => ({
      runKey: r.runKey,
      name: r.name,
      passed: r.passed,
      failed: r.failed,
      blocked: r.blocked,
      skipped: r.skipped,
      notRun: r.notRun,
      total: r.total,
      passRate: r.passRate,
    })),
    topFailing: summary.topFailing.map((c) => ({ caseKey: c.caseKey, title: c.title, failCount: c.failCount })),
    effectiveness: {
      defectsPer100Executions: effectiveness.defectsPer100Executions,
      flakyCaseRate: effectiveness.flakyCaseRate,
      flakyCaseCount: effectiveness.flakyCaseCount,
      avgHoursToFirstResult: effectiveness.avgHoursToFirstResult,
    },
  }
}
