/**
 * PRJA-4345: what a milestone report prints, in print order, for the chosen options and format. One definition for
 * the preview's `sections` and the renderers, so the preview never promises a section a format leaves out. Pure.
 */

import { resultLabel } from '../report-print/render'
import type { ReportCase, ReportRun, RunReportOptions } from '../report-print/types'
import type { MilestoneReportFormat } from '../../schema'

export interface MilestoneReportSection {
  key: string
  title: string
  /** Column titles, for a table section; [] for a section that isn't one table. */
  columns: string[]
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

export function defectStatusLabel(status: string): string {
  return DEFECT_STATUS_LABEL[status] ?? status
}

export function requirementStatusLabel(status: string): string {
  return REQUIREMENT_STATUS_LABEL[status] ?? status
}

const ADDITIONAL_FIELD_LABEL: Record<string, string> = {
  type: 'Type',
  priority: 'Priority',
  automationStatus: 'Automation status',
  tags: 'Tags',
}

/** The additional fields' titles, in the order asked, custom fields by name (unknown ones left out). */
export function additionalFieldTitles(options: RunReportOptions, customFieldNames: Map<string, string>): string[] {
  const out: string[] = []
  for (const f of options.details.additionalFields) {
    if (ADDITIONAL_FIELD_LABEL[f]) out.push(ADDITIONAL_FIELD_LABEL[f])
    else if (f.startsWith('customField:')) {
      const name = customFieldNames.get(f.slice('customField:'.length))
      if (name) out.push(name)
    }
  }
  return out
}

/** The Results table's own columns (every format): Key, Title, Result, Tested by, Tested at, then the chosen extras. */
export function resultColumns(options: RunReportOptions, customFieldNames: Map<string, string>): string[] {
  const cols = ['Key', 'Title', 'Result', 'Tested by', 'Tested at']
  if (options.caseDetails && options.details.folders) cols.push('Folder')
  if (options.caseDetails) cols.push(...additionalFieldTitles(options, customFieldNames))
  return cols
}

/** The per-result sub-sections case details add, in print order. */
export function resultSubSections(options: RunReportOptions): MilestoneReportSection[] {
  if (!options.caseDetails) return []
  const d = options.details
  const out: MilestoneReportSection[] = []
  if (d.linkedDefects) out.push({ key: 'results.defects', title: 'Defects', columns: ['Defect', 'Reporter', 'Issue date'] })
  if (d.resultCommentsAndAttachments) {
    out.push({ key: 'results.comments', title: 'Comments and attachments', columns: ['Comment', 'Author', 'Comment date'] })
  }
  if (d.linkedRequirements) out.push({ key: 'results.requirements', title: 'Requirements', columns: ['Requirement', 'Status'] })
  if (d.resultHistory) out.push({ key: 'results.history', title: 'History', columns: ['Test run', 'Result', 'Tested by', 'Tested at'] })
  if (d.caseContent) out.push({ key: 'results.content', title: 'Case content', columns: [] })
  if (d.caseAttachments) out.push({ key: 'results.caseAttachments', title: 'Test case attachments', columns: [] })
  return out
}

/** The CSV's columns: a leading Milestone, Run key and Run title, the Results columns, then each sub-section flattened. */
export function csvColumns(options: RunReportOptions, customFieldNames: Map<string, string>): string[] {
  const cols = ['Milestone', 'Run key', 'Run title', ...resultColumns(options, customFieldNames)]
  for (const sub of resultSubSections(options)) {
    if (sub.key === 'results.comments') cols.push('Comments', 'Result attachments')
    else cols.push(sub.title)
  }
  return cols
}

/** The run summary table's columns (every format's Summary; the CSV's whole file without case details). */
export const RUN_SUMMARY_COLUMNS = ['Run', 'Title', 'Status', 'Results', 'Passed', 'Failed', 'Blocked', 'Skipped', 'Not run']
export const CSV_SUMMARY_COLUMNS = ['Milestone', ...RUN_SUMMARY_COLUMNS]

/** The sections a report prints, in print order, with the columns of each table. */
export function milestoneReportSections(
  format: MilestoneReportFormat,
  options: RunReportOptions,
  customFieldNames: Map<string, string>,
): MilestoneReportSection[] {
  if (format === 'csv') {
    // A CSV is one table: with case details, one row per result, every sub-section flattened into its own columns;
    // without, the summary: one row per run with its counts.
    return options.caseDetails
      ? [{ key: 'results', title: 'Results', columns: csvColumns(options, customFieldNames) }]
      : [{ key: 'summary', title: 'Summary', columns: CSV_SUMMARY_COLUMNS }]
  }
  const out: MilestoneReportSection[] = [
    {
      key: 'summary',
      title: 'Summary',
      columns: RUN_SUMMARY_COLUMNS,
    },
    { key: 'runs', title: 'Runs', columns: [] },
  ]
  if (options.notPassedSummary) out.push({ key: 'notPassed', title: 'Not passed', columns: ['ID', 'Title', 'Tested by', 'Tested at'] })
  if (options.requirementsSummary) {
    out.push({ key: 'requirements', title: 'Requirements', columns: ['ID', 'Requirement title', 'Status', 'Linked to', 'Title', 'Result'] })
  }
  if (options.defectsSummary) {
    out.push({ key: 'defects', title: 'Defects', columns: ['ID', 'Defect title', 'Status', 'Linked to', 'Title', 'Result'] })
  }
  if (options.casesWithoutRequirements) {
    out.push({ key: 'casesWithoutRequirements', title: 'Cases without requirements', columns: ['ID', 'Title'] })
  }
  if (options.caseDetails) {
    out.push({ key: 'results', title: 'Results', columns: resultColumns(options, customFieldNames) })
    out.push(...resultSubSections(options))
  }
  if (options.auditTrail) out.push({ key: 'auditTrail', title: 'Audit trail', columns: ['At', 'By', 'Case', 'From', 'To', 'Event'] })
  return out
}

const csvFormatters = new Map<string, Intl.DateTimeFormat>()

/** `2026-11-12 19:57` in the IANA zone (sortable; spreadsheets read it as a date-time), or '' for none. */
export function sortableDateTime(value: Date | null | undefined, timeZone: string): string {
  if (!value) return ''
  let f = csvFormatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    csvFormatters.set(timeZone, f)
  }
  const parts = f.formatToParts(value)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

/** One entry of a flattened list: its parts joined with ` · `, empty parts left out. */
function entry(...parts: (string | null | undefined)[]): string {
  return parts.filter((p) => p && p.trim()).join(' · ')
}

/** The case content as text: precondition, then the steps (numbered, with their results) or the text template's. */
function contentText(c: ReportCase): string {
  const ct = c.content
  if (!ct) return ''
  const lines: string[] = []
  if (ct.preconditions) lines.push(`Precondition: ${ct.preconditions}`)
  if (ct.template === 'text') {
    if (ct.stepsText) lines.push(`Steps: ${ct.stepsText}`)
    if (ct.expectedResultText) lines.push(`Expected result: ${ct.expectedResultText}`)
  } else {
    ct.steps.forEach((s, i) => {
      lines.push(entry(`${i + 1}. ${s.action}`, s.expectedResult ? `Expected: ${s.expectedResult}` : null, resultLabel(s.result)))
    })
  }
  return lines.join('\n')
}

/**
 * One result's CSV values, in `csvColumns` order. A passed result's sub-section columns stay empty when Include
 * passed is off (as the HTML report prints a passed case without its blocks).
 */
export function csvRowValues(input: {
  milestoneRef: string
  run: ReportRun
  c: ReportCase
  options: RunReportOptions
  folderPaths: Map<string, string[]>
  fieldCount: number
  timeZone: string
}): string[] {
  const { c, options, timeZone } = input
  const row = [input.milestoneRef, input.run.runRef, input.run.title, c.caseRef, c.title, resultLabel(c.status), c.testedBy, sortableDateTime(c.testedAt, timeZone)]
  if (options.caseDetails && options.details.folders) {
    const path = c.folderId ? (input.folderPaths.get(c.folderId) ?? []) : []
    row.push(path.join(' / '))
  }
  if (options.caseDetails) {
    // loadCaseDetails writes `fields` in the order asked; a custom field it couldn't resolve is left out of both.
    for (let i = 0; i < input.fieldCount; i++) row.push(c.fields[i]?.value ?? '')
  }
  const blank = c.status === 'pass' && !options.details.includePassed
  for (const sub of resultSubSections(options)) {
    if (blank) {
      row.push('')
      if (sub.key === 'results.comments') row.push('')
      continue
    }
    switch (sub.key) {
      case 'results.defects':
        row.push(c.defects.map((d) => entry(d.ref, d.title, defectStatusLabel(d.status), d.reporter, sortableDateTime(d.linkedAt, timeZone))).join('\n'))
        break
      case 'results.comments':
        row.push(c.comments.map((x) => entry(x.author, sortableDateTime(x.at, timeZone), x.text)).join('\n'))
        row.push(c.resultAttachments.join('\n'))
        break
      case 'results.requirements':
        row.push(c.requirements.map((r) => entry(r.ref, r.title, requirementStatusLabel(r.status))).join('\n'))
        break
      case 'results.history':
        row.push(c.history.map((h) => entry(h.runRef, resultLabel(h.status), h.testedBy, sortableDateTime(h.testedAt, timeZone))).join('\n'))
        break
      case 'results.content':
        row.push(contentText(c))
        break
      case 'results.caseAttachments':
        row.push(c.caseAttachments.join('\n'))
        break
      default:
        row.push('')
    }
  }
  return row
}
