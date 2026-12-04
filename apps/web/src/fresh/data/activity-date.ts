import { formatRelativeTime } from './demo-model'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * WI-94: the "Case created" line on the Activity tab: an absolute date (`12 Mar 2021`, en-GB day month year) when
 * the time is more than 30 days ago, else the relative form the edit rows use (`3d ago`). Imported cases are often
 * years old, where "2041d ago" says little. Used on that line only.
 */
export function formatActivityDate(iso: string, now: number = Date.now()): string {
  const time = new Date(iso).getTime()
  if (Number.isNaN(time) || now - time <= 30 * DAY_MS) return formatRelativeTime(iso)
  return new Date(time).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}
