/**
 * WI-146: a project's test cases as a CSV in the CSV import's own layout, so the file re-imports unchanged. Pure: the
 * header and one row per case, no database. `CaseExportService` pages the cases and streams these lines.
 *
 * Every cell goes through `csvCell` (its formula guard stays, WI-53; the import removes it, `unguardCsvCell`). Steps,
 * Expected Result and Folder are escaped the way the import reads them back (`splitMarkedCell`, `splitFolderPath`).
 */
import type { CaseTemplate } from '../case-template'
import { csvCell } from '../utils/csv'

/** The built-in columns, each an exact alias in the import wizard's `HEADER_ALIASES`, before any custom field. */
export const CASES_CSV_BUILT_IN_HEADERS = [
  'Test case ID',
  'Title',
  'Folder',
  'Template',
  'Priority',
  'Type',
  'Automation status',
  'Owner',
  'Tags',
  'Description',
  'Preconditions',
  'Steps',
  'Expected Result',
] as const

/** Byte order mark, so a spreadsheet opens the file as UTF-8. */
export const CASES_CSV_BOM = '﻿'
export const CASES_CSV_LINE_END = '\r\n'

export interface CasesCsvField {
  id: string
  name: string
  type: string
}

export interface CasesCsvCase {
  caseRef: string
  title: string
  template: CaseTemplate
  priority: string
  type: string
  automationStatus: string
  /** The owner's email; null when none, or the user is gone. */
  ownerEmail: string | null
  tags: string[]
  description: string | null
  preconditions: string | null
  stepsText: string | null
  expectedResultText: string | null
  /** In step order. */
  steps: Array<{ action: string; expectedResult: string | null }>
  /** By field id, as the case API returns them (`getFieldValuesForCases`). */
  customValues: Record<string, string | boolean | string[] | null | undefined>
}

const LABEL: Record<string, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  functional: 'Functional',
  smoke: 'Smoke',
  regression: 'Regression',
  integration: 'Integration',
  security: 'Security',
  manual: 'Manual',
  automated: 'Automated',
  semi_automated: 'Semi-automated',
}

const label = (value: string) => LABEL[value] ?? value

/** A `[<digits>]` or `[Expected]` inside an action or expected result gets one backslash, so the import keeps it as text. */
export function escapeStepMarkers(text: string): string {
  return text.replace(/\[(?:\d+|Expected)\]/gi, (marker) => `\\${marker}`)
}

/** A `>` inside a folder name gets one backslash, so the import keeps it in the name. */
export function escapeFolderSegment(name: string): string {
  return name.replace(/>/g, '\\>')
}

/** The full path from the root, segments joined with ` > `; unfiled is blank. */
export function casesCsvFolderPath(segments: string[]): string {
  return segments.map(escapeFolderSegment).join(' > ')
}

/** `TC-123` → `123`, which migration mode keeps as the key; a key of any other shape → blank. */
export function casesCsvCaseId(caseRef: string): string {
  return /^TC-(\d+)$/.exec(caseRef)?.[1] ?? ''
}

/** A Steps case's two cells. Always `[1]`-marked (even one step), so the import never reads them as plain text. */
export function casesCsvStepCells(steps: CasesCsvCase['steps']): { steps: string; expectedResult: string } {
  if (steps.length === 0) return { steps: '', expectedResult: '' }
  const anyExpected = steps.some((step) => (step.expectedResult ?? '') !== '')
  return {
    steps: steps.map((step, index) => `[${index + 1}] ${escapeStepMarkers(step.action)}`.trimEnd()).join('\n'),
    expectedResult: anyExpected
      ? steps
          .map((step, index) => `[${index + 1}] ${escapeStepMarkers(step.expectedResult ?? '')}`.trimEnd())
          .join('\n')
      : '',
  }
}

/** A custom-field value written as the import reads it (`convertImportedCustomFieldValue`). */
export function casesCsvFieldValue(value: CasesCsvCase['customValues'][string]): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.join('; ')
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

const line = (cells: unknown[]) => cells.map(csvCell).join(',') + CASES_CSV_LINE_END

export function casesCsvHeader(fields: CasesCsvField[]): string {
  return line([...CASES_CSV_BUILT_IN_HEADERS, ...fields.map((field) => field.name)])
}

export function casesCsvRow(row: CasesCsvCase, folderPath: string[], fields: CasesCsvField[]): string {
  const stepCells =
    row.template === 'text'
      ? { steps: row.stepsText ?? '', expectedResult: row.expectedResultText ?? '' }
      : casesCsvStepCells(row.steps)
  return line([
    casesCsvCaseId(row.caseRef),
    row.title,
    casesCsvFolderPath(folderPath),
    row.template === 'text' ? 'Text' : 'Steps',
    label(row.priority),
    label(row.type),
    label(row.automationStatus),
    row.ownerEmail ?? '',
    row.tags.join('; '),
    row.description ?? '',
    row.preconditions ?? '',
    stepCells.steps,
    stepCells.expectedResult,
    ...fields.map((field) => casesCsvFieldValue(row.customValues[field.id])),
  ])
}
