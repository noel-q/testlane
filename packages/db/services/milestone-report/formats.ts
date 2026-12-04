/**
 * PRJA-4345: the five formats a milestone report is generated in: file extension, content type, the cap on results
 * listed with case details, and whether its renderer has shipped. Pure: no database.
 */

import type { MilestoneReportFormat } from '../../schema'

export interface MilestoneReportFormatInfo {
  label: string
  ext: string
  contentType: string
  /**
   * Most result rows (run cases, after the filter, across the chosen runs) a report with case details may list.
   * Measured on a warm server with Dev's 512 MB heap (hub review of !306, 2026-11-25), keeping the heap peak under
   * about 435 MB (15% headroom). The worst data is one run with history, step results and comments on: there HTML at
   * 25,000 peaked at 388 MB, XLSX at 25,000 at 320 MB, PDF at 25,000 at 444 MB and at 15,000 at 430 MB. CSV and XLSX
   * stream row by row: 100,000 results over four runs peaked at 370 and 379 MB. DOCX: the `docx` library builds the whole document in memory before packing: 1,000 reached 512 MB (2,500
   * crashed the server), 500 peaked at 373 MB; a streamed DOCX is a December follow-up. A summaries-only report (case
   * details off) has no cap.
   */
  cap: number
}

export const MILESTONE_REPORT_FORMAT_INFO: Record<MilestoneReportFormat, MilestoneReportFormatInfo> = {
  csv: { label: 'CSV', ext: 'csv', contentType: 'text/csv; charset=utf-8', cap: 200_000 },
  xlsx: {
    label: 'XLSX',
    ext: 'xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    cap: 200_000,
  },
  html: { label: 'HTML', ext: 'html', contentType: 'text/html; charset=utf-8', cap: 25_000 },
  pdf: { label: 'PDF', ext: 'pdf', contentType: 'application/pdf', cap: 15_000 },
  docx: {
    label: 'DOCX',
    ext: 'docx',
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    cap: 500,
  },
}

/** The cap that applies, or null when the report lists no case details. */
export function milestoneReportCap(format: MilestoneReportFormat, caseDetails: boolean): number | null {
  return caseDetails ? MILESTONE_REPORT_FORMAT_INFO[format].cap : null
}

/** The words a refusal over the cap carries (task-01's), also the preview's `capExceeded.message`. */
export function milestoneReportTooLargeMessage(format: MilestoneReportFormat, count: number, limit: number): string {
  const n = count.toLocaleString('en-US')
  const m = limit.toLocaleString('en-US')
  return `This report would list ${n} results; the most a ${MILESTONE_REPORT_FORMAT_INFO[format].label} report can list is ${m}. Choose fewer runs, add a filter, or choose CSV or XLSX.`
}

/** `yyyy-mm-dd` of `at` in the IANA zone. */
export function dateInZone(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** `<PROJECTKEY>-<MS-n>-milestone-report-<yyyy-mm-dd>.<ext>`, ASCII letters, digits, `-`, `_` and `.` only. */
export function milestoneReportFileName(input: {
  projectKey: string
  milestoneRef: string
  format: MilestoneReportFormat
  at: Date
  timeZone: string
}): string {
  const safe = (v: string) =>
    v
      .normalize('NFKD')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'X'
  const stem = `${safe(input.projectKey.toUpperCase())}-${safe(input.milestoneRef)}-milestone-report-${dateInZone(input.at, input.timeZone)}`
  return `${stem}.${MILESTONE_REPORT_FORMAT_INFO[input.format].ext}`
}
