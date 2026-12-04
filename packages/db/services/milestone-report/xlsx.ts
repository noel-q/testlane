/**
 * PRJA-4345: the milestone report as XLSX, written with exceljs's streaming `stream.xlsx.WorkbookWriter` (never the
 * in-memory `Workbook`), so a 200,000-result report runs in constant memory. Sheets:
 * - **Summary**: the milestone's header and counts, and one row per run with its counts.
 * - **Results** (with case details): one row per result, the CSV's columns, frozen header row and an autofilter;
 *   "Tested at" is a real date cell shown in the report's time zone.
 * - **Comments**, **History** and **Case content**, only when chosen: one row per entry, keyed by run key and case key.
 * Text cells take the CSV's formula guard (a leading `=`, `+`, `-` or `@` gets a `'`). Rows are committed as written;
 * the producer waits while more than 8 MiB of output is unread.
 */

import { PassThrough } from 'node:stream'
import ExcelJS from 'exceljs'
import { resultLabel } from '../report-print/render'
import type { ReportCase, ReportRun, RunReportOptions } from '../report-print/types'
import { additionalFieldTitles, csvColumns, csvRowValues, RUN_SUMMARY_COLUMNS, sortableDateTime } from './columns'
import { customFieldNames } from './csv'
import type { MilestoneReportChunk, PreparedMilestoneReport } from './data'
import { coverLines, milestoneSummaryLines, runSummaryRow, type MilestoneRenderContext } from './layout'

const HIGH_WATER = 8 * 1024 * 1024
const FORMULA_LEAD = /^[=+\-@\t\r]/
const DATE_FORMAT = 'yyyy-mm-dd hh:mm'

/** csvCell's guard for a text cell (a lone `-`, the empty marker, is no formula); numbers and dates pass through. */
function guard(value: unknown): unknown {
  if (typeof value !== 'string' || value === '-') return value
  return FORMULA_LEAD.test(value) ? `'${value}` : value
}

/** The date as a cell showing its wall-clock time in the zone (spreadsheet dates have no zone). */
function zonedDate(value: Date | null | undefined, timeZone: string): Date | null {
  if (!value) return null
  const text = sortableDateTime(value, timeZone) // yyyy-mm-dd HH:mm in the zone
  return new Date(`${text.replace(' ', 'T')}:00Z`)
}

type Sheet = ExcelJS.Worksheet

function header(sheet: Sheet, titles: string[], widths?: number[]): void {
  sheet.columns = titles.map((t, i) => ({ header: t, key: `c${i}`, width: widths?.[i] ?? Math.min(Math.max(t.length + 4, 12), 60) }))
  const row = sheet.getRow(1)
  row.font = { bold: true }
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEF2F6' } }
  row.commit()
}

export async function* renderMilestoneReportXlsx(
  prepared: PreparedMilestoneReport,
  pages: AsyncIterable<MilestoneReportChunk>,
  options: RunReportOptions,
  ctx: MilestoneRenderContext,
): AsyncGenerator<Uint8Array> {
  const out = new PassThrough()
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: true, useSharedStrings: false })
  wb.creator = 'Testlane'
  wb.created = ctx.generatedAt
  const tz = ctx.timeZone
  const d = options.details
  const detailed = options.caseDetails
  let stopped = false

  const produce = async () => {
    // Summary.
    const summary = wb.addWorksheet('Summary')
    header(summary, ['Milestone report', ''], [28, 70])
    for (const [label, value] of [...coverLines(prepared, ctx), ['', ''] as [string, string], ...milestoneSummaryLines(prepared)]) {
      summary.addRow([label, guard(value)]).commit()
    }
    summary.addRow([]).commit()
    const head = summary.addRow(RUN_SUMMARY_COLUMNS)
    head.font = { bold: true }
    head.commit()
    for (const { run, counts } of prepared.runs) summary.addRow(runSummaryRow(run, counts).map(guard)).commit()
    await summary.commit()

    const names = customFieldNames(prepared)
    const resultCols = csvColumns(options, names)
    const testedAtCol = resultCols.indexOf('Tested at')
    const fieldCount = detailed ? additionalFieldTitles(options, names).length : 0
    let results: Sheet | null = null
    let comments: Sheet | null = null
    let history: Sheet | null = null
    let content: Sheet | null = null
    if (detailed) {
      results = wb.addWorksheet('Results', { views: [{ state: 'frozen', ySplit: 1 }] })
      results.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: resultCols.length } }
      header(results, resultCols)
      results.getColumn(testedAtCol + 1).numFmt = DATE_FORMAT
      if (d.resultCommentsAndAttachments) {
        comments = wb.addWorksheet('Comments', { views: [{ state: 'frozen', ySplit: 1 }] })
        header(comments, ['Run key', 'Case key', 'Author', 'Date', 'Comment'], [12, 12, 22, 18, 80])
        comments.getColumn(4).numFmt = DATE_FORMAT
      }
      if (d.resultHistory) {
        history = wb.addWorksheet('Result history', { views: [{ state: 'frozen', ySplit: 1 }] })
        header(history, ['Run key', 'Case key', 'Test run', 'Result', 'Tested by', 'Tested at'], [12, 12, 12, 12, 22, 18])
        history.getColumn(6).numFmt = DATE_FORMAT
      }
      if (d.caseContent) {
        content = wb.addWorksheet('Case content', { views: [{ state: 'frozen', ySplit: 1 }] })
        header(content, ['Run key', 'Case key', 'Step', 'Action', 'Expected', 'Result'], [12, 12, 14, 60, 50, 12])
      }
    }

    const caseRows = (run: ReportRun, c: ReportCase) => {
      const values: unknown[] = csvRowValues({ milestoneRef: prepared.milestone.ref, run, c, options, folderPaths: prepared.folderPaths, fieldCount, timeZone: tz }).map(guard)
      if (testedAtCol >= 0) values[testedAtCol] = zonedDate(c.testedAt, tz)
      results!.addRow(values).commit()
      if (c.status === 'pass' && !d.includePassed) return
      for (const x of comments ? c.comments : []) comments!.addRow([run.runRef, c.caseRef, guard(x.author), zonedDate(x.at, tz), guard(x.text)]).commit()
      if (comments && c.resultAttachments.length) {
        comments.addRow([run.runRef, c.caseRef, '', null, guard(`Attachments: ${c.resultAttachments.join(', ')}`)]).commit()
      }
      for (const h of history ? c.history : []) {
        history!.addRow([run.runRef, c.caseRef, h.runRef, resultLabel(h.status), guard(h.testedBy), zonedDate(h.testedAt, tz)]).commit()
      }
      if (content && c.content) {
        const ct = c.content
        if (ct.preconditions) content.addRow([run.runRef, c.caseRef, 'Precondition', guard(ct.preconditions), '', '']).commit()
        if (ct.template === 'text') {
          content.addRow([run.runRef, c.caseRef, 'Steps', guard(ct.stepsText ?? ''), guard(ct.expectedResultText ?? ''), '']).commit()
        } else {
          ct.steps.forEach((s, i) => content!.addRow([run.runRef, c.caseRef, `Step ${i + 1}`, guard(s.action), guard(s.expectedResult ?? ''), resultLabel(s.result)]).commit())
        }
      }
    }

    for await (const chunk of pages) {
      if (stopped) return
      if (chunk.kind !== 'cases' || !results) continue
      for (const c of chunk.cases) caseRows(chunk.run, c)
      while (out.readableLength > HIGH_WATER && !stopped) await new Promise((r) => setTimeout(r, 5))
    }
    for (const sheet of [results, comments, history, content]) if (sheet) await sheet.commit()
    await wb.commit()
  }

  const producer = produce().catch((err: unknown) => {
    out.destroy(err instanceof Error ? err : new Error(String(err)))
  })
  try {
    for await (const chunk of out as AsyncIterable<Buffer>) yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  } finally {
    stopped = true
    await producer
  }
}
