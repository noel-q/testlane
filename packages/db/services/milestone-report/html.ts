/**
 * PRJA-4345: the milestone report as one self-contained HTML file (styles inline, no external assets), printable
 * from a browser as WI-160's reports are. Built from WI-160's renderer (`report-print/render.ts`): the plan report's
 * look, with a milestone cover and summary in place of the plan's, and every value through its `htmlEscape`.
 *
 * Streamed: the document head, the cover and the summary first, then per run its body, its case details one page at
 * a time, and its audit trail; never the whole document as one string. Unlike WI-160's single-run table, a folder row
 * is printed each time the folder changes between consecutive results (a page can't regroup the whole run).
 */

import {
  anchor,
  auditTable,
  caseDetailBlocks,
  caseKeyCell,
  CASE_ICON,
  casesWithoutRequirementsTable,
  defectsTable,
  descriptionBlock,
  documentShell,
  FOLDER_ICON,
  formatDateTime,
  htmlEscape,
  makeCtx,
  notPassedTable,
  pageHeader,
  requirementsTable,
  resultsBar,
  runStatusLabel,
  section,
  seg,
  statusIcon,
  summaryBlock,
  table,
  type Ctx,
} from '../report-print/render'
import type { ReportCase, RunReportData, RunReportOptions } from '../report-print/types'
import { RUN_SUMMARY_COLUMNS } from './columns'
import type { MilestoneReportChunk, PreparedMilestoneReport } from './data'
import { coverLines, folderLabel, milestoneName, milestoneSummaryLines, reportTitle, runCreatedLine, runHeading, type MilestoneRenderContext } from './layout'

const encoder = new TextEncoder()
const BODY = '\u0000BODY\u0000'

const MILESTONE_ICON_LARGE =
  '<svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="30" fill="#E8F1FB" stroke="#0B5CAD" stroke-width="2.5"/><path d="M22 48V16" stroke="#0B5CAD" stroke-width="3" stroke-linecap="round"/><path d="M22 17h20l-5 7 5 7H22z" fill="#0B5CAD"/></svg>'

function milestoneCover(prepared: PreparedMilestoneReport, ctx: MilestoneRenderContext): string {
  const lines = coverLines(prepared, ctx)
    .filter(([label]) => label !== 'Organisation')
    .map(([label, value]) => `<div class="cover-lbl">${htmlEscape(label)}</div>\n<div class="cover-val">${htmlEscape(value)}</div>`)
    .join('\n')
  return `<section class="cover">
<div class="cover-top"><div class="cover-org">${htmlEscape(prepared.header.orgName)}</div></div>
<div class="cover-main">
<div class="cover-icon">${MILESTONE_ICON_LARGE}</div>
<div class="cover-kicker">Report</div>
<div class="cover-kind">Milestone report</div>
${lines}
</div>
<div class="cover-by">Report by <b>Testlane</b></div>
</section>`
}

function summarySection(prepared: PreparedMilestoneReport, rctx: Ctx): string {
  const facts = table(
    ['Milestone', milestoneName(prepared)],
    milestoneSummaryLines(prepared).map(([label, value]) => `<tr><td>${htmlEscape(label)}</td><td>${htmlEscape(value)}</td></tr>`),
  )
  const runRows = prepared.runs.map(({ run, counts }) => {
    const href = `${rctx.baseUrl}/${seg(rctx.projectKey)}/testruns/tr/${seg(run.runRef)}`
    return `<tr><td class="id">${anchor(run.runRef, href, rctx)}</td><td>${htmlEscape(run.title)}</td><td class="nw">${htmlEscape(runStatusLabel(run.status))}</td><td>${counts.total}</td><td>${counts.passed}</td><td>${counts.failed}</td><td>${counts.blocked}</td><td>${counts.skipped}</td><td>${counts.notRun}</td><td>${resultsBar(counts)}</td></tr>`
  })
  return [
    '<h2>Summary</h2>',
    facts,
    section('Test runs in this report', prepared.runs.length, table([...RUN_SUMMARY_COLUMNS, ''], runRows)),
  ].join('\n')
}

function runData(prepared: PreparedMilestoneReport, chunk: Extract<MilestoneReportChunk, { kind: 'run' }>, cases: ReportCase[], ctx: MilestoneRenderContext): RunReportData {
  return {
    orgName: prepared.header.orgName,
    projectName: prepared.header.projectName,
    projectKey: prepared.header.projectKey,
    generatedAt: ctx.generatedAt,
    generatedBy: ctx.generatedBy,
    run: chunk.run,
    counts: chunk.counts,
    cases,
    folderPaths: prepared.folderPaths,
    audit: null,
  }
}

export async function* renderMilestoneReportHtml(
  prepared: PreparedMilestoneReport,
  pages: AsyncIterable<MilestoneReportChunk>,
  options: RunReportOptions,
  ctx: MilestoneRenderContext,
): AsyncGenerator<Uint8Array> {
  const rctx = makeCtx(prepared.header.projectKey, options, { timeZone: ctx.timeZone, baseUrl: ctx.baseUrl })
  const [head, tail] = documentShell(reportTitle(prepared), BODY).split(BODY) as [string, string]
  yield encoder.encode(
    [
      head,
      milestoneCover(prepared, ctx),
      '<main>',
      pageHeader(prepared.header.projectName, milestoneName(prepared)),
      summarySection(prepared, rctx),
      descriptionBlock('Additional description', options.additionalDescription),
    ].join('\n'),
  )

  let current: RunReportData | null = null
  let lastFolder: string | null = null
  let listed = 0
  for await (const chunk of pages) {
    if (chunk.kind === 'run') {
      current = runData(prepared, chunk, chunk.summaryCases ?? [], ctx)
      lastFolder = null
      listed = chunk.filteredCount
      const parts = [
        '<section class="run-section">',
        `<h1 class="run-h">${htmlEscape(runHeading(chunk.run))}</h1>`,
        `<div class="run-created">${htmlEscape(runCreatedLine(chunk.run, ctx.timeZone))}</div>`,
        `<div class="status-box">Test run status: <b>${htmlEscape(runStatusLabel(chunk.run.status))}</b></div>`,
        options.runDescription ? descriptionBlock('Test run description', chunk.run.description) : '',
        summaryBlock(chunk.counts),
        options.notPassedSummary ? notPassedTable(current, rctx) : '',
        options.requirementsSummary ? requirementsTable(current, rctx) : '',
        options.defectsSummary ? defectsTable(current, rctx) : '',
        options.casesWithoutRequirements ? casesWithoutRequirementsTable(current, rctx) : '',
      ]
      if (options.caseDetails) {
        parts.push(
          listed > 0
            ? `<h2>Test case details (${listed})</h2>\n<table class="t"><thead><tr><th></th><th>ID</th><th>Title</th><th>Tested by</th><th>Tested at</th></tr></thead><tbody>`
            : `<h2>Test case details (0)</h2>\n<p class="empty">No test cases match this report.</p>`,
        )
      }
      // The summary rows have been printed: keep only the run for the detail pages.
      current = { ...current, cases: [] }
      yield encoder.encode(parts.filter(Boolean).join('\n'))
    } else if (chunk.kind === 'cases' && current) {
      const rows: string[] = []
      for (const c of chunk.cases) {
        if (options.details.folders) {
          const folder = folderLabel(c, prepared.folderPaths)
          if (folder !== lastFolder) {
            rows.push(`<tr class="folder"><td colspan="5">${FOLDER_ICON}${htmlEscape(folder)}</td></tr>`)
            lastFolder = folder
          }
        }
        rows.push(
          `<tr><td class="ic">${statusIcon(c.status)}</td><td class="id">${caseKeyCell(c, chunk.run.runRef, rctx)}</td><td>${CASE_ICON} ${htmlEscape(c.title)}</td><td class="nw">${htmlEscape(c.testedBy || '-')}</td><td class="nw">${htmlEscape(formatDateTime(c.testedAt, ctx.timeZone))}</td></tr>`,
        )
        if (c.status === 'pass' && !options.details.includePassed) continue
        const blocks = caseDetailBlocks(c, current, options, rctx)
        if (blocks) rows.push(`<tr class="sub-row"><td colspan="5">${blocks}</td></tr>`)
      }
      yield encoder.encode(rows.join('\n'))
    } else if (chunk.kind === 'runEnd') {
      const parts: string[] = []
      if (options.caseDetails && listed > 0) parts.push('</tbody></table>')
      if (options.auditTrail && current) parts.push(auditTable({ ...current, audit: chunk.audit ?? [] }, rctx))
      parts.push('</section>')
      current = null
      yield encoder.encode(parts.join('\n'))
    }
  }
  yield encoder.encode(`\n</main>${tail}`)
}
