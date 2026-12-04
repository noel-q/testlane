import { formatRelativeTime } from './demo-model'

function toDate(value: string | number | Date | null | undefined): Date | null {
  if (value == null || value === '') return null
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

/** Absolute audit/history timestamp: YYYY-MM-DD HH:MM:SS UTC */
export function formatAuditTimestamp(value: string | number | Date | null | undefined): string {
  const d = toDate(value)
  if (!d) return '—'
  const datePart = d.toLocaleDateString('en-CA', { timeZone: 'UTC' })
  const timePart = d.toLocaleTimeString('en-GB', {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  return `${datePart} ${timePart} UTC`
}

/** Relative form for title/tooltip on audit timestamps. */
export function formatAuditTimestampTitle(value: string | number | Date | null | undefined): string {
  const d = toDate(value)
  if (!d) return ''
  return formatRelativeTime(d.toISOString())
}
