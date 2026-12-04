/**
 * WI-219: the organisation's PDF export row limit, the most rows one list PDF
 * (Audit Trail, Users) holds. Pure: no database, so the web page can import the
 * bounds.
 *
 * Stored in `organisations.settings` under `pdfExportRowCap`, as a string like
 * the other keys. Only a Super Admin sets it (`setOrgPdfRowCap`). The upper bound
 * is the audit CSV's own cap (`AUDIT_EXPORT_MAX_ROWS`), so a PDF never holds more
 * than the CSV.
 */

export const PDF_ROW_CAP_DEFAULT = 2_000
export const PDF_ROW_CAP_MIN = 100
export const PDF_ROW_CAP_MAX = 10_000
export const PDF_ROW_CAP_SETTING = 'pdfExportRowCap'

/** True for a whole number from `PDF_ROW_CAP_MIN` to `PDF_ROW_CAP_MAX`. */
export function isValidPdfRowCap(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= PDF_ROW_CAP_MIN && value <= PDF_ROW_CAP_MAX
}

/** The organisation's limit; absent, not a whole number, or out of bounds reads as the default. */
export function readOrgPdfRowCap(settings: Record<string, string> | null | undefined): number {
  const raw = settings?.[PDF_ROW_CAP_SETTING]
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return PDF_ROW_CAP_DEFAULT
  const n = Number(raw.trim())
  return isValidPdfRowCap(n) ? n : PDF_ROW_CAP_DEFAULT
}
