/**
 * PRJA-4345 (milestone report generation): the paged data model every renderer reads.
 *
 * Built on WI-160's loaders (`report-print/run-report-data.ts`), never on `buildRunData`, which loads every run case's
 * details at once. First a light pass: per chosen run, oldest first, `selectReportCases` (light columns, the filter
 * applied) to count the results and check the cap before any detail is read. Then `milestoneReportPages` yields, per
 * run, a run header (the run, its unfiltered counts) and pages of at most `pageSize` detailed `ReportCase`s, each page
 * loaded by `loadCaseDetails` and let go before the next. Memory grows with the light rows, never with the details.
 *
 * The report reads data and holds nothing (testlane-shared.mdc §1, background work): runs and cases stay editable while
 * it renders, and the report is a snapshot of what it read, page by page.
 */

import { and, eq, inArray, isNull, ne } from 'drizzle-orm'
import { milestones, organisations, projects, testRuns } from '../../schema'
import { db } from '../../src/index'
import { milestoneSummaryCounts, type MilestoneSummaryCounts } from '../milestone-rollup'
import {
  loadAudit,
  loadCaseDetails,
  loadCounts,
  loadFolderPaths,
  loadReportRuns,
  resolveReportFilter,
  selectReportCases,
  userNameMap,
  type LightCase,
  type ResolvedFilter,
} from '../report-print/run-report-data'
import type { ReportAuditEvent, ReportCase, ReportRun, RunReportOptions, StatusCounts } from '../report-print/types'
import { MilestoneReportServiceError } from './errors'

/** The most runs one report may name (as the milestone runs route, `MILESTONE_RUNS_MAX`). */
export const MILESTONE_REPORT_RUNS_MAX = 500
/** Detailed results loaded per page. */
export const MILESTONE_REPORT_PAGE_SIZE = 500

let pageSizeOverride: number | null = null

/** Specs only: a smaller page (1), so a cancel is seen between pages of a small run. `null` restores the default. */
export function setMilestoneReportPageSizeForTests(size: number | null): void {
  pageSizeOverride = size
}

export function milestoneReportPageSize(): number {
  return pageSizeOverride ?? MILESTONE_REPORT_PAGE_SIZE
}

export interface MilestoneReportMilestone {
  id: string
  ref: string
  title: string
  description: string | null
  status: 'active' | 'closed'
  startAt: Date | null
  dueAt: Date | null
}

/** The milestone in the project, else 404 MILESTONE_NOT_FOUND. Read directly: access is the caller's check. */
export async function loadReportMilestone(projectId: string, milestoneId: string): Promise<MilestoneReportMilestone> {
  const [row] = await db
    .select({
      id: milestones.id,
      ref: milestones.milestoneRef,
      title: milestones.title,
      description: milestones.description,
      startAt: milestones.startAt,
      dueAt: milestones.dueAt,
      closedAt: milestones.closedAt,
    })
    .from(milestones)
    .where(and(eq(milestones.id, milestoneId), eq(milestones.projectId, projectId)))
    .limit(1)
  if (!row) throw new MilestoneReportServiceError('Milestone not found.', 'MILESTONE_NOT_FOUND')
  return {
    id: row.id,
    ref: row.ref,
    title: row.title,
    description: row.description,
    status: row.closedAt ? 'closed' : 'active',
    startAt: row.startAt,
    dueAt: row.dueAt,
  }
}

/**
 * The chosen runs, checked: each in the project, linked to the milestone, not archived and not in the Recycle Bin
 * (the plan report's rule with the milestone in place of the plan). Oldest first. 400 RUN_NOT_IN_MILESTONE otherwise.
 */
export async function loadMilestoneReportRuns(projectId: string, milestoneId: string, runIds: string[]): Promise<ReportRun[]> {
  const wanted = [...new Set(runIds)]
  if (wanted.length === 0) throw new MilestoneReportServiceError('Choose at least one test run.', 'INVALID_INPUT')
  if (wanted.length > MILESTONE_REPORT_RUNS_MAX) {
    throw new MilestoneReportServiceError(`Choose at most ${MILESTONE_REPORT_RUNS_MAX} test runs.`, 'INVALID_INPUT')
  }
  const allowed = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, projectId),
        eq(testRuns.milestoneId, milestoneId),
        ne(testRuns.status, 'archived'),
        isNull(testRuns.recycledAt),
        inArray(testRuns.id, wanted),
      ),
    )
  if (allowed.length !== wanted.length) {
    throw new MilestoneReportServiceError(
      'A chosen test run is not an Active or Closed run of this milestone.',
      'RUN_NOT_IN_MILESTONE',
    )
  }
  return loadReportRuns(projectId, wanted)
}

export interface MilestoneReportHeader {
  orgId: string
  orgName: string
  projectName: string
  projectKey: string
}

export async function loadMilestoneReportHeader(projectId: string): Promise<MilestoneReportHeader> {
  const [row] = await db
    .select({ orgId: projects.orgId, name: projects.name, slug: projects.slug, orgName: organisations.name })
    .from(projects)
    .innerJoin(organisations, eq(organisations.id, projects.orgId))
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!row) throw new MilestoneReportServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  return { orgId: row.orgId, orgName: row.orgName, projectName: row.name, projectKey: row.slug.toUpperCase() }
}

/** One chosen run after the light pass. `light` is emptied once the run's pages have been read. */
export interface LightRun {
  run: ReportRun
  /** The whole run's counts (unfiltered): the status bar and the Summary's per-run row. */
  counts: StatusCounts
  light: LightCase[]
  /** Results the report lists for this run (after the filter). */
  filteredCount: number
}

/** The light pass: everything a renderer prints before the first detail page, and the counts the cap checks. */
export interface PreparedMilestoneReport {
  projectId: string
  header: MilestoneReportHeader
  milestone: MilestoneReportMilestone
  summary: MilestoneSummaryCounts
  filter: ResolvedFilter
  runs: LightRun[]
  /** Result rows (run cases) after the filter, across the chosen runs. */
  totalResults: number
  /** Distinct test cases among them. */
  distinctCases: number
  /** Folder id → path, root first; empty unless case details show folders. */
  folderPaths: Map<string, string[]>
}

export async function prepareMilestoneReport(input: {
  projectId: string
  milestoneId: string
  runIds: string[]
  options: RunReportOptions
  /** Load folder paths (renderers that print them); the preview doesn't. */
  withFolders?: boolean
}): Promise<PreparedMilestoneReport> {
  const [header, milestone] = await Promise.all([
    loadMilestoneReportHeader(input.projectId),
    loadReportMilestone(input.projectId, input.milestoneId),
  ])
  const runs = await loadMilestoneReportRuns(input.projectId, milestone.id, input.runIds)
  const filter = await resolveReportFilter(
    input.projectId,
    input.options.filter,
    runs.map((r) => r.id),
    input.options.details.additionalFields,
  )
  const lightRuns: LightRun[] = []
  let totalResults = 0
  const caseIds = new Set<string>()
  for (const run of runs) {
    const [light, counts] = await Promise.all([selectReportCases(run.id, filter, undefined), loadCounts(run.id)])
    for (const c of light) caseIds.add(c.testCaseId)
    lightRuns.push({ run, counts, light, filteredCount: light.length })
    totalResults += light.length
  }
  const [summary, folderPaths] = await Promise.all([
    milestoneSummaryCounts(input.projectId, milestone.id),
    input.withFolders && input.options.caseDetails && input.options.details.folders
      ? loadFolderPaths(input.projectId)
      : Promise.resolve(new Map<string, string[]>()),
  ])
  return {
    projectId: input.projectId,
    header,
    milestone,
    summary,
    filter,
    runs: lightRuns,
    totalResults,
    distinctCases: caseIds.size,
    folderPaths,
  }
}

export type MilestoneReportChunk =
  | {
      kind: 'run'
      index: number
      run: ReportRun
      counts: StatusCounts
      filteredCount: number
      /**
       * With `withSummaries`: every listed result of the run, loaded only with what the run-level tables need (tested
       * by and at, linked defects and requirements; no comments, content or history), for Not passed, Requirements,
       * Defects and Cases without requirements, which print before the details. Null when none of them is chosen.
       */
      summaryCases: ReportCase[] | null
    }
  | { kind: 'cases'; run: ReportRun; cases: ReportCase[] }
  | { kind: 'runEnd'; run: ReportRun; /** With `withSummaries` and the audit trail chosen: the run's events. */ audit: ReportAuditEvent[] | null }

export interface MilestoneReportPageHooks {
  /** Runs before every page is loaded (the runner's cancel, stop and heartbeat checks); throws to stop the report. */
  beforePage?: () => Promise<void>
  /** After a page is yielded and consumed, with the results it held. */
  onPage?: (results: number) => Promise<void>
  /** Load each run's summary rows and audit trail too (the HTML, PDF and DOCX renderers). */
  withSummaries?: boolean
}

function wantsRunSummaries(options: RunReportOptions): boolean {
  return options.notPassedSummary || options.requirementsSummary || options.defectsSummary || options.casesWithoutRequirements
}

/**
 * Per run, oldest first: its header (with its summary rows when asked), then its results in pages of
 * `milestoneReportPageSize()` detailed cases, then its end (with its audit trail when asked). Without case details no
 * detail page is read: the run's results count as processed at once.
 */
export async function* milestoneReportPages(
  prepared: PreparedMilestoneReport,
  options: RunReportOptions,
  hooks: MilestoneReportPageHooks = {},
): AsyncGenerator<MilestoneReportChunk> {
  const size = milestoneReportPageSize()
  const summaryOptions: RunReportOptions = { ...options, caseDetails: false }
  for (const [index, lr] of prepared.runs.entries()) {
    let summaryCases: ReportCase[] | null = null
    if (hooks.withSummaries && wantsRunSummaries(options)) {
      summaryCases = []
      for (let start = 0; start < lr.light.length; start += MILESTONE_REPORT_PAGE_SIZE) {
        await hooks.beforePage?.()
        const page = lr.light.slice(start, start + MILESTONE_REPORT_PAGE_SIZE)
        summaryCases.push(...(await loadCaseDetails(prepared.projectId, lr.run, page, summaryOptions, prepared.filter.customFields)))
      }
    }
    yield { kind: 'run', index, run: lr.run, counts: lr.counts, filteredCount: lr.filteredCount, summaryCases }
    summaryCases = null
    if (options.caseDetails) {
      for (let start = 0; start < lr.light.length; start += size) {
        await hooks.beforePage?.()
        const page = lr.light.slice(start, start + size)
        const cases = await loadCaseDetails(prepared.projectId, lr.run, page, options, prepared.filter.customFields)
        yield { kind: 'cases', run: lr.run, cases }
        await hooks.onPage?.(page.length)
      }
    } else {
      await hooks.beforePage?.()
      await hooks.onPage?.(lr.light.length)
    }
    // The run's light rows are no longer needed: let them go before the next run.
    lr.light = []
    let audit: ReportAuditEvent[] | null = null
    if (hooks.withSummaries && options.auditTrail) {
      await hooks.beforePage?.()
      audit = await loadAudit(lr.run.id)
    }
    yield { kind: 'runEnd', run: lr.run, audit }
  }
}

/** Names of users, for the view's "created by" (re-exported so the service needs one import). */
export { userNameMap }
