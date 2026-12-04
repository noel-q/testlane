/** Shared import-error CSV shape. Client download and server-side stored reports
 * must emit the same columns and grouping (BUG-122b). */

import { csvCell } from '../utils/csv'

export type ImportErrorRow = {
  row: number
  message: string
  title?: string
  folder?: string
  externalId?: string
}

function firstPresent(
  current: string | undefined,
  next: string | undefined,
): string | undefined {
  return current || next || undefined
}

/**
 * BUG-349: a report message that is a warning, not an error. The Testiny import writes its warnings as `Warning: …`
 * (TestinyImportService); a row whose every message is a warning isn't counted as needing attention.
 */
export function isImportWarningMessage(message: string): boolean {
  return message.startsWith('Warning')
}

/** Group raw import error entries so one CSV row is counted once (BUG-121). */
export function groupImportErrorsByRow(
  errors: ImportErrorRow[],
): Array<{
  row: number
  messages: string[]
  title?: string
  folder?: string
  externalId?: string
}> {
  const grouped = new Map<
    number,
    { messages: string[]; title?: string; folder?: string; externalId?: string }
  >()
  for (const error of errors) {
    const existing = grouped.get(error.row)
    if (existing) {
      existing.messages.push(error.message)
      existing.title = firstPresent(existing.title, error.title)
      existing.folder = firstPresent(existing.folder, error.folder)
      existing.externalId = firstPresent(existing.externalId, error.externalId)
    } else {
      grouped.set(error.row, {
        messages: [error.message],
        title: error.title,
        folder: error.folder,
        externalId: error.externalId,
      })
    }
  }
  return [...grouped.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([row, value]) => ({ row, ...value }))
}

/** One line per distinct row, with identifiers and all reasons joined. */
export function buildImportErrorCsv(errors: ImportErrorRow[]): string {
  const grouped = groupImportErrorsByRow(errors)
  const lines = [
    // N-BUG-55: readable headers, for CSV and Testiny imports alike.
    'Row,Title,Folder,External ID,Message',
    ...grouped.map(
      (error) =>
        [
          error.row,
          csvCell(error.title),
          csvCell(error.folder),
          csvCell(error.externalId),
          csvCell(error.messages.join(' | ')),
        ].join(','),
    ),
  ]
  return lines.join('\n')
}
