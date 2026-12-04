/**
 * N-WI-22 (support tickets in Testlane): the SLA clock in business time.
 *
 * Business time is the UNION of two windows, Monday to Friday, each judged in its own time zone:
 * UK 09:00-17:30 Europe/London and India 09:30-18:30 Asia/Kolkata. In UTC that is 04:00-17:30 while the UK is on
 * GMT and 04:00-16:30 while it is on BST. No public holidays.
 *
 * - Hour targets count business minutes forward from the start.
 * - Day targets fall due at 17:30 London on the Nth business day after the London calendar day the clock starts.
 * - Pauses: elapsed = business time from start to now minus business time inside pauses; each closed pause moves
 *   the due time later by its business minutes.
 * - Calendar targets (`{ calendarHours }`, P1; Noel, 2026-11-25) count every hour, 24/7, weekends included; pauses
 *   still subtract, in calendar time.
 *
 * Pure functions, no database, no date library: wall-clock parts come from Intl.DateTimeFormat with `timeZone`
 * (as services/report-print/render.ts does). Never the machine's local time.
 */

import type { SlaClock, SlaTarget } from './contract'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

type Window = { timeZone: string; startMinute: number; endMinute: number }

/** The two windows, in local minutes after midnight. */
const WINDOWS: readonly Window[] = [
  { timeZone: 'Europe/London', startMinute: 9 * 60, endMinute: 17 * 60 + 30 },
  { timeZone: 'Asia/Kolkata', startMinute: 9 * 60 + 30, endMinute: 18 * 60 + 30 },
]

const LONDON = 'Europe/London'
/** Day targets fall due at this London wall-clock time. */
const DAY_TARGET_END_MINUTE = 17 * 60 + 30

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formatters.set(timeZone, f)
  }
  return f
}

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number }

function localParts(ms: number, timeZone: string): LocalParts {
  const out: Record<string, number> = {}
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value)
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  }
}

/** The zone's offset from UTC at an instant, in ms (London in BST: +3,600,000). */
function offsetMs(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(ms / 1000) * 1000
}

/** The UTC instant of a local wall-clock time (no window edge falls in a DST gap, so one correction is enough). */
function localToUtc(year: number, month: number, day: number, minuteOfDay: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day) + minuteOfDay * MINUTE
  const first = wall - offsetMs(wall, timeZone)
  const second = wall - offsetMs(first, timeZone)
  return second
}

function isWeekday(year: number, month: number, day: number): boolean {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return dow >= 1 && dow <= 5
}

type Interval = [number, number]

/**
 * The merged business intervals that come from local calendar date `y-m-d` in each zone. Both windows of one date
 * lie inside the same UTC calendar date, so walking UTC dates walks business days.
 */
function intervalsForDate(year: number, month: number, day: number): Interval[] {
  if (!isWeekday(year, month, day)) return []
  const raw: Interval[] = WINDOWS.map((w) => [
    localToUtc(year, month, day, w.startMinute, w.timeZone),
    localToUtc(year, month, day, w.endMinute, w.timeZone),
  ])
  raw.sort((a, b) => a[0] - b[0])
  const merged: Interval[] = []
  for (const iv of raw) {
    const last = merged[merged.length - 1]
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1])
    else merged.push([iv[0], iv[1]])
  }
  return merged
}

function utcDateParts(ms: number): [number, number, number] {
  const d = new Date(ms)
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]
}

/** Business intervals from the UTC day of `fromMs` onward, one day at a time. */
function* intervalsFrom(fromMs: number): Generator<Interval> {
  let dayStart = Math.floor(fromMs / DAY) * DAY
  // A day target can be years away only through bad input; stop rather than loop for ever.
  for (let i = 0; i < 366 * 20; i++) {
    const [y, m, d] = utcDateParts(dayStart)
    yield* intervalsForDate(y, m, d)
    dayStart += DAY
  }
}

/** True when the instant is inside business time (window start inclusive, end exclusive). */
export function isBusinessInstant(d: Date): boolean {
  const ms = d.getTime()
  const [y, m, day] = utcDateParts(ms)
  return intervalsForDate(y, m, day).some(([s, e]) => ms >= s && ms < e)
}

/** Business time between two instants, in ms (0 when b is not after a). */
export function businessMsBetween(a: Date, b: Date): number {
  const from = a.getTime()
  const to = b.getTime()
  if (!(to > from)) return 0
  let total = 0
  for (const [s, e] of intervalsFrom(from)) {
    if (s >= to) break
    if (e <= from) continue
    total += Math.min(e, to) - Math.max(s, from)
  }
  return total
}

/** Whole business minutes between two instants (0 when b is not after a). */
export function businessMinutesBetween(a: Date, b: Date): number {
  return Math.floor(businessMsBetween(a, b) / MINUTE)
}

/**
 * The instant `n` business minutes after `start` (fractions allowed). Starting outside business time, the count
 * begins at the next window. `n <= 0` returns `start` unchanged.
 */
export function addBusinessMinutes(start: Date, n: number): Date {
  let remaining = n * MINUTE
  const from = start.getTime()
  if (!(remaining > 0)) return new Date(from)
  for (const [s, e] of intervalsFrom(from)) {
    if (e <= from) continue
    const begin = Math.max(s, from)
    const available = e - begin
    if (remaining <= available) return new Date(begin + remaining)
    remaining -= available
  }
  throw new Error('addBusinessMinutes: target too far ahead')
}

/**
 * 17:30 London on the Nth business day (Monday to Friday, London calendar) after the London calendar day of
 * `start`. `n <= 0` gives 17:30 London on the start's own day.
 */
export function addBusinessDays(start: Date, n: number): Date {
  const p = localParts(start.getTime(), LONDON)
  let cursor = Date.UTC(p.year, p.month - 1, p.day)
  let counted = 0
  while (counted < n) {
    cursor += DAY
    const [y, m, d] = utcDateParts(cursor)
    if (isWeekday(y, m, d)) counted++
  }
  const [y, m, d] = utcDateParts(cursor)
  return new Date(localToUtc(y, m, d, DAY_TARGET_END_MINUTE, LONDON))
}

/** How a clock measures time: business time, or every hour (24/7) for a calendar target. */
type Measure = { between(a: Date, b: Date): number; add(start: Date, ms: number): Date }

const BUSINESS_MEASURE: Measure = {
  between: businessMsBetween,
  add: (start, ms) => addBusinessMinutes(start, ms / MINUTE),
}

const CALENDAR_MEASURE: Measure = {
  between: (a, b) => Math.max(0, b.getTime() - a.getTime()),
  add: (start, ms) => new Date(start.getTime() + Math.max(0, ms)),
}

function measureFor(target: NonNullable<SlaTarget>): Measure {
  return 'calendarHours' in target ? CALENDAR_MEASURE : BUSINESS_MEASURE
}

/** The original due time of a target, before any pause moves it. Null target → null. */
export function targetDueAt(start: Date, target: SlaTarget): Date | null {
  if (!target) return null
  if ('calendarHours' in target) return new Date(start.getTime() + target.calendarHours * 60 * MINUTE)
  return 'hours' in target ? addBusinessMinutes(start, target.hours * 60) : addBusinessDays(start, target.days)
}

/** Minutes from `start` to the target's original due time, measured as the target counts (business or calendar). */
export function slaTargetMinutes(start: Date, target: SlaTarget): number | null {
  const due = targetDueAt(start, target)
  if (!target || !due) return null
  return Math.round(measureFor(target).between(start, due) / MINUTE)
}

export type SlaPause = { startedAt: Date; endedAt: Date | null }

/**
 * One SLA clock at `now`, measured in business time, or in every hour for a calendar target (P1):
 * - no target → state `none`, no due time, no percentage;
 * - `dueAt` is the original due time moved later by the measured time of every closed pause;
 * - `percentUsed` = floor(elapsed ÷ measured time from start to the original due time × 100), where elapsed is
 *   measured time from start to `metAt` (or now) minus measured time inside pauses;
 * - `met` / `breached` once `metAt` is set (met on or before `dueAt`); otherwise `breached` once now is past the due
 *   time (an open pause also moves it, by the time paused so far), `paused` inside an open pause, else `running`.
 */
export function slaClock(input: {
  start: Date
  target: SlaTarget
  pauses?: readonly SlaPause[]
  metAt?: Date | null
  now: Date
}): SlaClock {
  const { start, target, now } = input
  const metAt = input.metAt ?? null
  const metIso = metAt ? metAt.toISOString() : null
  const originalDue = targetDueAt(start, target)
  if (!target || !originalDue) return { dueAt: null, state: 'none', percentUsed: null, metAt: metIso }
  const m = measureFor(target)

  const end = metAt ?? now
  const startMs = start.getTime()
  const endMs = end.getTime()
  let closedPauseMs = 0
  let openPauseMs = 0
  let open = false
  for (const p of input.pauses ?? []) {
    const ps = new Date(Math.max(p.startedAt.getTime(), startMs))
    if (p.endedAt) {
      // The whole closed pause moves the due time; only the part before `end` comes off elapsed.
      closedPauseMs += m.between(ps, p.endedAt)
    } else {
      open = true
      openPauseMs += m.between(ps, end)
    }
  }
  const pausedBeforeEnd = (input.pauses ?? []).reduce((sum, p) => {
    const ps = Math.max(p.startedAt.getTime(), startMs)
    const pe = Math.min(p.endedAt ? p.endedAt.getTime() : endMs, endMs)
    return sum + m.between(new Date(ps), new Date(pe))
  }, 0)

  const targetMs = m.between(start, originalDue)
  const elapsedMs = Math.max(0, m.between(start, end) - pausedBeforeEnd)
  const percentUsed = targetMs > 0 ? Math.floor((elapsedMs / targetMs) * 100) : 100
  const dueAt = closedPauseMs > 0 ? m.add(originalDue, closedPauseMs) : originalDue

  let state: SlaClock['state']
  if (metAt) {
    state = metAt.getTime() <= dueAt.getTime() ? 'met' : 'breached'
  } else {
    const effectiveDue = openPauseMs > 0 ? m.add(dueAt, openPauseMs) : dueAt
    state = now.getTime() > effectiveDue.getTime() ? 'breached' : open ? 'paused' : 'running'
  }
  return { dueAt: dueAt.toISOString(), state, percentUsed, metAt: metIso }
}
