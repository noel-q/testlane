import {
  buildImportErrorCsv,
  type ImportErrorRow,
} from '@testlane/db/import/error-csv'

export {
  buildImportErrorCsv,
  groupImportErrorsByRow,
  type ImportErrorRow,
} from '@testlane/db/import/error-csv'

/** Download one line per distinct row, with identifiers and all reasons joined. */
export function downloadImportErrorCsv(
  errors: ImportErrorRow[],
  fileName = 'import-errors.csv',
): void {
  const lines = buildImportErrorCsv(errors)
  const blob = new Blob([lines], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  URL.revokeObjectURL(url)
}
