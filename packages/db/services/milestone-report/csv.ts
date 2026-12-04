/**
 * PRJA-4345: the milestone report as CSV. One row per result (run case, after the filter), runs oldest first, each
 * run's results in run order, under a header row: a leading Milestone, Run key and Run title, the Results columns,
 * then comments, attachment names, history and the other chosen sub-sections flattened into their own columns (one
 * entry per line, each `author · date · text`).
 *
 * UTF-8 with a BOM (Excel then reads accents right), CRLF line ends, RFC 4180 quoting, and every text cell through
 * `csvCell`, which guards formula injection (BUG-221, WI-53). Streamed: one chunk per page of results, never the
 * whole file in memory.
 */

import { csvCell } from '../../src/utils/csv'
import type { RunReportOptions } from '../report-print/types'
import { additionalFieldTitles, CSV_SUMMARY_COLUMNS, csvColumns, csvRowValues } from './columns'
import type { MilestoneReportChunk, PreparedMilestoneReport } from './data'
import { runSummaryRow } from './layout'

const BOM = '\uFEFF'
const CRLF = '\r\n'
const encoder = new TextEncoder()

function line(values: unknown[]): string {
  return values.map(csvCell).join(',') + CRLF
}

/** Custom field id → name, for the column titles. */
export function customFieldNames(prepared: PreparedMilestoneReport): Map<string, string> {
  return new Map([...prepared.filter.customFields.values()].map((f) => [f.id, f.name]))
}

export async function* renderMilestoneReportCsv(
  prepared: PreparedMilestoneReport,
  pages: AsyncIterable<MilestoneReportChunk>,
  options: RunReportOptions,
  ctx: { timeZone: string },
): AsyncGenerator<Uint8Array> {
  if (!options.caseDetails) {
    // Summary only: one row per run with its counts (the pages are read for the progress and the checks).
    let text = BOM + line(CSV_SUMMARY_COLUMNS)
    for (const { run, counts } of prepared.runs) text += line([prepared.milestone.ref, ...runSummaryRow(run, counts)])
    for await (const _chunk of pages) {
      // Nothing to print per page.
    }
    yield encoder.encode(text)
    return
  }
  const names = customFieldNames(prepared)
  const fieldCount = options.caseDetails ? additionalFieldTitles(options, names).length : 0
  yield encoder.encode(BOM + line(csvColumns(options, names)))
  for await (const chunk of pages) {
    if (chunk.kind !== 'cases' || chunk.cases.length === 0) continue
    let text = ''
    for (const c of chunk.cases) {
      text += line(
        csvRowValues({
          milestoneRef: prepared.milestone.ref,
          run: chunk.run,
          c,
          options,
          folderPaths: prepared.folderPaths,
          fieldCount,
          timeZone: ctx.timeZone,
        }),
      )
    }
    yield encoder.encode(text)
  }
}
