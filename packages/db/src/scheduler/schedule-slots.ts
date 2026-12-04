/**
 * Scheduled-run slot arithmetic (WI-39), in UTC. The browser's old rule
 * (FreshProvider MARK_SCHEDULE_FIRED) moved to the server: `once` has no next
 * slot; daily and weekly add 1 or 7 days; monthly adds one calendar month,
 * clamped to that month's last day (31 Jan → 28 Feb). Clamping each step
 * drifts (28 Feb → 28 Mar); that is accepted.
 */

export type ScheduleCadence = 'once' | 'daily' | 'weekly' | 'monthly'

const DAY_MS = 86_400_000
/** The same loop guard the browser used. */
const MAX_STEPS = 400

function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
}

/** One cadence step from `from`. `once` returns null. */
export function addScheduleStep(from: Date, cadence: ScheduleCadence): Date | null {
  switch (cadence) {
    case 'once':
      return null
    case 'daily':
      return new Date(from.getTime() + DAY_MS)
    case 'weekly':
      return new Date(from.getTime() + 7 * DAY_MS)
    case 'monthly': {
      const next = new Date(from.getTime())
      const day = from.getUTCDate()
      next.setUTCDate(1)
      next.setUTCMonth(from.getUTCMonth() + 1)
      next.setUTCDate(Math.min(day, daysInUtcMonth(next.getUTCFullYear(), next.getUTCMonth())))
      return next
    }
  }
}

/**
 * The first slot after `now`, stepping from the due slot `from`; null for
 * `once` (the schedule deactivates). A daily schedule three days overdue
 * fires once and moves to the next future slot.
 */
export function nextScheduleSlot(from: Date, cadence: ScheduleCadence, now: Date): Date | null {
  let next = addScheduleStep(from, cadence)
  let guard = 1
  while (next && next.getTime() <= now.getTime() && guard < MAX_STEPS) {
    next = addScheduleStep(next, cadence)
    guard += 1
  }
  return next
}

/** `YYYY-MM-DD` of a slot in UTC, for the spawned run's name. */
export function slotDateLabel(slot: Date): string {
  return slot.toISOString().slice(0, 10)
}
