/**
 * The one CSV cell writer for every CSV Testlane produces (BUG-221): run, dashboard and reports exports (server and
 * browser), the Admin Users export, the Audit Trail and Admin Audit Log exports, the bulk-invite results and the
 * import error report. Imports nothing from the database, so client components can use it too.
 *
 * - `null`, `undefined` and `''` are an empty cell (no quotes).
 * - A number, bigint or boolean is written as it is, unquoted and unguarded, so `-5` stays a number.
 * - Any other value is text: if it starts with `=`, `+`, `-`, `@`, a tab or a carriage return it gets a leading `'`,
 *   so a spreadsheet shows it as text instead of running it as a formula (WI-53, OWASP CSV injection); then it is
 *   always wrapped in double quotes with inner quotes doubled.
 */

const FORMULA_LEAD = /^[=+\-@\t\r]/

export function csvCell(value: unknown): string {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value)
  const text = String(value)
  const guarded = FORMULA_LEAD.test(text) ? `'${text}` : text
  return `"${guarded.replace(/"/g, '""')}"`
}

/**
 * WI-146: the exact inverse of `csvCell`'s formula guard, for the CSV import. A cell whose first character is `'` and
 * whose second is `=`, `+`, `-`, `@`, a tab or a carriage return loses that `'`, so a Testlane export re-imports as it was
 * (`'- a` → `- a`). Any other cell, `'plain` included, is returned unchanged. Spreadsheets treat a leading `'` the same
 * way, so a CSV saved from Excel reads the same.
 */
export function unguardCsvCell(value: string): string {
  return value.length >= 2 && value[0] === "'" && FORMULA_LEAD.test(value.slice(1)) ? value.slice(1) : value
}
