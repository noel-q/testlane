/** Database time helpers for the scheduler (WI-08, WI-39). */

/**
 * A DATETIME from a raw db.execute() row. mysql2 can hand these back as
 * zone-less 'YYYY-MM-DD HH:MM:SS' strings, which `new Date()` would read as
 * local time; the database clock and these columns are UTC.
 */
export function parseUtcDateTime(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`)
}
