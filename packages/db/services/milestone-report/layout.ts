/**
 * PRJA-4345: what every format prints the same way: the render context, the cover's lines, the milestone summary, the
 * per-run summary rows and the run headings. Pure: the renderers (csv, html, pdf, docx, xlsx) only lay these out.
 */

import { formatDateTime, resultLabel } from '../report-print/render'
import type { ReportCase, ReportRun, RunReportOptions, StatusCounts } from '../report-print/types'
import type { PreparedMilestoneReport } from './data'

export interface MilestoneRenderContext {
  /** IANA; every date prints in it. */
  timeZone: string
  /** The app's address for links, without a trailing slash. */
  baseUrl: string
  generatedAt: Date
  generatedBy: string
  /**
   * The runner's cancel and stop check (throws to stop). The paged data calls it before every page; a renderer that
   * does a long step of its own (DOCX packing) calls it first.
   */
  checkpoint?: () => Promise<void>
}

/** A renderer: the prepared report and its pages in, the file's bytes out. */
export type MilestoneReportRenderer = (
  prepared: PreparedMilestoneReport,
  pages: AsyncIterable<import('./data').MilestoneReportChunk>,
  options: RunReportOptions,
  ctx: MilestoneRenderContext,
) => AsyncIterable<Uint8Array>

export function reportTitle(prepared: PreparedMilestoneReport): string {
  return `Testlane milestone report '${prepared.milestone.title} (${prepared.milestone.ref}) - ${prepared.header.projectName}'`
}

export function milestoneName(prepared: PreparedMilestoneReport): string {
  return `${prepared.milestone.ref} — ${prepared.milestone.title}`
}

/** The cover's label and value lines, in order. */
export function coverLines(prepared: PreparedMilestoneReport, ctx: MilestoneRenderContext): [string, string][] {
  const m = prepared.milestone
  const tz = ctx.timeZone
  return [
    ['Organisation', prepared.header.orgName],
    ['Project', `${prepared.header.projectName} (${prepared.header.projectKey})`],
    ['Milestone', milestoneName(prepared)],
    ['Start', m.startAt ? formatDateTime(m.startAt, tz) : '-'],
    ['Due', m.dueAt ? formatDateTime(m.dueAt, tz) : '-'],
    ['Status', m.status === 'closed' ? 'Closed' : 'Active'],
    ['Report created', `${formatDateTime(ctx.generatedAt, tz)}${ctx.generatedBy ? ` by ${ctx.generatedBy}` : ''}`],
    ['Time zone', tz],
  ]
}

function pct(n: number | null): string {
  return n === null ? '-' : `${n.toFixed(2).replace(/\.00$/, '')}%`
}

/** The milestone's own counts (unfiltered, from the milestone roll-up), as label and value lines. */
export function milestoneSummaryLines(prepared: PreparedMilestoneReport): [string, string][] {
  const s = prepared.summary
  const r = s.results
  return [
    ['Completion rate', pct(s.completionRate)],
    ['Test runs', `${s.runs.total} (${s.runs.open} active, ${s.runs.closed} closed)`],
    ['Results', String(r.total)],
    ['Passed', `${r.passed} (${pct(s.percentages.passed)})`],
    ['Failed', `${r.failed} (${pct(s.percentages.failed)})`],
    ['Blocked', `${r.blocked} (${pct(s.percentages.blocked)})`],
    ['Skipped', `${r.skipped} (${pct(s.percentages.skipped)})`],
    ['Not run', `${r.notRun} (${pct(s.percentages.notRun)})`],
    ['Defects', String(s.defectCount)],
    ['Requirements', String(s.requirementCount)],
  ]
}

export function runStatusText(status: string): string {
  return status === 'sealed' ? 'Closed' : status === 'archived' ? 'Archived' : 'Active'
}

/** One row of the Summary's run table (`RUN_SUMMARY_COLUMNS`). */
export function runSummaryRow(run: ReportRun, counts: StatusCounts): (string | number)[] {
  return [run.runRef, run.title, runStatusText(run.status), counts.total, counts.passed, counts.failed, counts.blocked, counts.skipped, counts.notRun]
}

export function runHeading(run: ReportRun): string {
  return `Test run ${run.title} (${run.runRef})`
}

export function runCreatedLine(run: ReportRun, timeZone: string): string {
  return `Created ${formatDateTime(run.createdAt, timeZone)}${run.createdBy ? ` by ${run.createdBy}` : ''} · ${runStatusText(run.status)}`
}

/** The run-level tables' rows (Not passed, Requirements, Defects, Cases without requirements), from the summary rows. */
export function notPassedRows(cases: ReportCase[], timeZone: string): string[][] {
  return cases
    .filter((c) => c.status !== 'pass')
    .map((c) => [resultLabel(c.status), c.caseRef, c.title, c.testedBy || '-', formatDateTime(c.testedAt, timeZone)])
}

export function requirementRows(cases: ReportCase[], label: (s: string) => string): string[][] {
  const out: string[][] = []
  for (const c of cases) for (const r of c.requirements) out.push([r.ref, r.title, label(r.status), c.caseRef, c.title, resultLabel(c.status)])
  return out
}

export function defectRows(cases: ReportCase[], label: (s: string) => string): string[][] {
  const out: string[][] = []
  for (const c of cases) for (const d of c.defects) out.push([d.ref, d.title, label(d.status), c.caseRef, c.title, resultLabel(c.status)])
  return out
}

export function casesWithoutRequirementRows(cases: ReportCase[]): string[][] {
  return cases.filter((c) => c.requirements.length === 0).map((c) => [resultLabel(c.status), c.caseRef, c.title])
}

/** The Testlane page of a run case, for links (as WI-160's report builds it). */
export function runCaseHref(baseUrl: string, projectKey: string, runRef: string, caseRef: string): string {
  const seg = encodeURIComponent
  return `${baseUrl}/${seg(projectKey)}/testruns/tr/${seg(runRef)}/tc/${seg(caseRef.replace(/^TC-/i, ''))}`
}

export function caseHref(baseUrl: string, projectKey: string, caseRef: string): string {
  const seg = encodeURIComponent
  return `${baseUrl}/${seg(projectKey)}/testcases/tc/${seg(caseRef.replace(/^TC-/i, ''))}`
}

/** The folder path a result prints under ('No folder' when none). */
export function folderLabel(c: ReportCase, folderPaths: Map<string, string[]>): string {
  const path = c.folderId ? (folderPaths.get(c.folderId) ?? []) : []
  return path.length ? path.join(' / ') : 'No folder'
}
