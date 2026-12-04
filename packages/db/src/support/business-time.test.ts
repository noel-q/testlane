/**
 * N-WI-22 (support tickets in Testlane): the business-hours SLA clock. All instants in UTC.
 * Business time = UK 09:00-17:30 London ∪ India 09:30-18:30 Kolkata, Monday to Friday
 * (UTC 04:00-17:30 on GMT, 04:00-16:30 on BST).
 * Run from packages/db: pnpm test:support-unit
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  addBusinessDays,
  addBusinessMinutes,
  businessMinutesBetween,
  isBusinessInstant,
  slaClock,
  targetDueAt,
} from './business-time'
import { FIRST_RESPONSE_TARGET, RESOLUTION_TARGET, slaTone, type SlaClock } from './contract'

const utc = (s: string) => new Date(`${s}Z`)
const iso = (d: Date) => d.toISOString()
const H = 60

describe('addBusinessMinutes', () => {
  it('Mon 2026-11-30 10:00 + 4 business hours → 14:00', () => {
    assert.equal(iso(addBusinessMinutes(utc('2026-11-30T10:00:00'), 4 * H)), '2026-11-30T14:00:00.000Z')
  })
  it('Fri 2026-11-27 16:00 + 4 business hours → Mon 2026-11-30 06:30', () => {
    assert.equal(iso(addBusinessMinutes(utc('2026-11-27T16:00:00'), 4 * H)), '2026-11-30T06:30:00.000Z')
  })
  it('Sat 2026-11-28 12:00 + 8 business hours → Mon 2026-11-30 12:00', () => {
    assert.equal(iso(addBusinessMinutes(utc('2026-11-28T12:00:00'), 8 * H)), '2026-11-30T12:00:00.000Z')
  })
  it('Mon 2026-11-30 17:00 + 24 business hours → Wed 2026-12-02 14:00', () => {
    assert.equal(iso(addBusinessMinutes(utc('2026-11-30T17:00:00'), 24 * H)), '2026-12-02T14:00:00.000Z')
  })
  it('Fri 2026-07-03 16:00 (BST) + 4 business hours → Mon 2026-07-06 07:30', () => {
    assert.equal(iso(addBusinessMinutes(utc('2026-07-03T16:00:00'), 4 * H)), '2026-07-06T07:30:00.000Z')
  })
  it('starts before the window: Mon 02:00 + 1 hour → 05:00 (India opens at 04:00 UTC)', () => {
    assert.equal(iso(addBusinessMinutes(utc('2026-11-30T02:00:00'), H)), '2026-11-30T05:00:00.000Z')
  })
  it('n = 0 returns the start unchanged', () => {
    assert.equal(iso(addBusinessMinutes(utc('2026-11-28T12:00:00'), 0)), '2026-11-28T12:00:00.000Z')
  })
})

describe('addBusinessDays', () => {
  it('Tue 2026-12-01 10:00 + 1 business day → Wed 2026-12-02 17:30', () => {
    assert.equal(iso(addBusinessDays(utc('2026-12-01T10:00:00'), 1)), '2026-12-02T17:30:00.000Z')
  })
  it('Tue 2026-12-01 10:00 + 3 business days → Fri 2026-12-04 17:30', () => {
    assert.equal(iso(addBusinessDays(utc('2026-12-01T10:00:00'), 3)), '2026-12-04T17:30:00.000Z')
  })
  it('skips the weekend: Fri 2026-11-27 + 1 → Mon 2026-11-30 17:30', () => {
    assert.equal(iso(addBusinessDays(utc('2026-11-27T12:00:00'), 1)), '2026-11-30T17:30:00.000Z')
  })
  it('in BST, 17:30 London is 16:30 UTC: Wed 2026-07-01 + 1 → Thu 2026-07-02 16:30', () => {
    assert.equal(iso(addBusinessDays(utc('2026-07-01T09:00:00'), 1)), '2026-07-02T16:30:00.000Z')
  })
  it('counts from the London calendar day: Mon 2026-07-06 23:30 UTC is Tue 00:30 BST → + 1 is Wed', () => {
    assert.equal(iso(addBusinessDays(utc('2026-07-06T23:30:00'), 1)), '2026-07-08T16:30:00.000Z')
  })
})

describe('businessMinutesBetween', () => {
  it('Fri 2026-11-27 17:00 and Mon 2026-11-30 05:00 → 90', () => {
    assert.equal(businessMinutesBetween(utc('2026-11-27T17:00:00'), utc('2026-11-30T05:00:00')), 90)
  })
  it('a whole GMT weekday is 13.5 hours; a BST one is 12.5', () => {
    assert.equal(businessMinutesBetween(utc('2026-11-30T00:00:00'), utc('2026-12-01T00:00:00')), 810)
    assert.equal(businessMinutesBetween(utc('2026-07-06T00:00:00'), utc('2026-07-07T00:00:00')), 750)
  })
  it('is 0 when b is not after a', () => {
    assert.equal(businessMinutesBetween(utc('2026-11-30T12:00:00'), utc('2026-11-30T10:00:00')), 0)
  })
})

describe('isBusinessInstant', () => {
  it('window start inclusive, end exclusive; weekends never', () => {
    assert.equal(isBusinessInstant(utc('2026-11-30T04:00:00')), true)
    assert.equal(isBusinessInstant(utc('2026-11-30T03:59:00')), false)
    assert.equal(isBusinessInstant(utc('2026-11-30T17:29:00')), true)
    assert.equal(isBusinessInstant(utc('2026-11-30T17:30:00')), false)
    assert.equal(isBusinessInstant(utc('2026-07-06T16:30:00')), false)
    assert.equal(isBusinessInstant(utc('2026-11-28T12:00:00')), false)
  })
})

describe('slaClock', () => {
  const start = utc('2026-11-30T10:00:00') // Monday
  const p2 = RESOLUTION_TARGET.P2 // 3 business days → Thu 2026-12-03 17:30

  it('P2 resolution falls due at 17:30 London on the 3rd business day', () => {
    assert.equal(iso(targetDueAt(start, p2)!), '2026-12-03T17:30:00.000Z')
    const c = slaClock({ start, target: p2, now: utc('2026-11-30T12:00:00') })
    assert.equal(c.state, 'running')
    assert.equal(c.dueAt, '2026-12-03T17:30:00.000Z')
  })

  it('a 2-business-hour pause moves the due time 2 business hours later and freezes percentUsed', () => {
    const pauseStart = utc('2026-12-01T10:00:00')
    const pauseEnd = utc('2026-12-01T12:00:00')
    const before = slaClock({ start, target: p2, now: pauseStart })
    const during = slaClock({ start, target: p2, pauses: [{ startedAt: pauseStart, endedAt: null }], now: utc('2026-12-01T11:00:00') })
    const after = slaClock({ start, target: p2, pauses: [{ startedAt: pauseStart, endedAt: pauseEnd }], now: pauseEnd })
    assert.equal(during.state, 'paused')
    assert.equal(during.percentUsed, before.percentUsed)
    assert.equal(after.percentUsed, before.percentUsed)
    assert.equal(after.state, 'running')
    // Thu 17:30 + 2 business hours: Thu's window is over, so Fri 04:00 + 2h.
    assert.equal(after.dueAt, '2026-12-04T06:00:00.000Z')
    assert.equal(before.dueAt, '2026-12-03T17:30:00.000Z')
  })

  it('a due time in the past gives breached', () => {
    const c = slaClock({ start, target: { hours: 4 }, now: utc('2026-11-30T14:01:00') })
    assert.equal(c.state, 'breached')
    assert.equal(slaTone(c), 'red')
  })

  it('met on or before the due time; breached when met late', () => {
    assert.equal(slaClock({ start, target: { hours: 4 }, metAt: utc('2026-11-30T14:00:00'), now: utc('2026-12-05T00:00:00') }).state, 'met')
    const late = slaClock({ start, target: { hours: 4 }, metAt: utc('2026-11-30T14:05:00'), now: utc('2026-12-05T00:00:00') })
    assert.equal(late.state, 'breached')
    assert.equal(late.metAt, '2026-11-30T14:05:00.000Z')
  })

  it('P5 resolution gives none', () => {
    const c = slaClock({ start, target: RESOLUTION_TARGET.P5, now: utc('2026-12-30T00:00:00') })
    assert.deepEqual(c, { dueAt: null, state: 'none', percentUsed: null, metAt: null })
    assert.equal(slaTone(c), 'none')
  })

  it('percentUsed 74 is not amber, 75 is (floor of elapsed ÷ target)', () => {
    // 4-hour target = 240 business minutes: 74 % = 177.6 min, 75 % = 180 min.
    const at74 = slaClock({ start, target: { hours: 4 }, now: utc('2026-11-30T12:59:00') }) // 179 min → 74
    const at75 = slaClock({ start, target: { hours: 4 }, now: utc('2026-11-30T13:00:00') }) // 180 min → 75
    assert.equal(at74.percentUsed, 74)
    assert.equal(at75.percentUsed, 75)
    assert.equal(slaTone(at74), 'ok')
    assert.equal(slaTone(at75), 'amber')
    const fake = (percentUsed: number): SlaClock => ({ dueAt: 'x', state: 'running', percentUsed, metAt: null })
    assert.equal(slaTone(fake(74)), 'ok')
    assert.equal(slaTone(fake(75)), 'amber')
  })

  it('a resolved pause continues the same clock after a reopen', () => {
    const t = { hours: 24 } // a 24-business-hour clock
    const resolvedAt = utc('2026-11-30T12:00:00')
    const reopenedAt = utc('2026-12-01T12:00:00')
    const c = slaClock({ start, target: t, pauses: [{ startedAt: resolvedAt, endedAt: reopenedAt }], now: utc('2026-12-01T13:00:00') })
    // 2 business hours before resolve + 1 after reopen = 180 of 1,440 → 12 %.
    assert.equal(c.percentUsed, 12)
    assert.equal(c.state, 'running')
  })
})

describe('P1 on the calendar clock (Noel, 2026-11-25)', () => {
  it('P1 targets are calendar hours; P2-P5 stay in business time', () => {
    assert.deepEqual(FIRST_RESPONSE_TARGET.P1, { calendarHours: 4 })
    assert.deepEqual(RESOLUTION_TARGET.P1, { calendarHours: 24 })
    assert.deepEqual(FIRST_RESPONSE_TARGET.P2, { hours: 8 })
    assert.deepEqual(RESOLUTION_TARGET.P2, { days: 3 })
  })
  it('P1 first response counts the weekend: Fri 2026-11-27 16:00 + 4 hours → Fri 20:00', () => {
    assert.equal(iso(targetDueAt(utc('2026-11-27T16:00:00'), FIRST_RESPONSE_TARGET.P1)!), '2026-11-27T20:00:00.000Z')
  })
  it('P1 resolution: Sat 2026-11-28 12:00 + 24 hours → Sun 12:00', () => {
    const c = slaClock({ start: utc('2026-11-28T12:00:00'), target: RESOLUTION_TARGET.P1, now: utc('2026-11-28T18:00:00') })
    assert.equal(c.dueAt, '2026-11-29T12:00:00.000Z')
    assert.equal(c.percentUsed, 25)
    assert.equal(c.state, 'running')
    assert.equal(slaClock({ start: utc('2026-11-28T12:00:00'), target: RESOLUTION_TARGET.P1, now: utc('2026-11-29T12:01:00') }).state, 'breached')
  })
  it('a P1 pause subtracts in calendar time and moves the due time by the same hours', () => {
    const start = utc('2026-11-28T00:00:00')
    const pauses = [{ startedAt: utc('2026-11-28T06:00:00'), endedAt: utc('2026-11-28T09:00:00') }]
    const c = slaClock({ start, target: RESOLUTION_TARGET.P1, pauses, now: utc('2026-11-28T12:00:00') })
    // 12 hours since start minus 3 paused = 9 of 24 → 37 %; due 3 hours later.
    assert.equal(c.percentUsed, 37)
    assert.equal(c.dueAt, '2026-11-29T03:00:00.000Z')
    const open = slaClock({ start, target: RESOLUTION_TARGET.P1, pauses: [{ startedAt: utc('2026-11-28T06:00:00'), endedAt: null }], now: utc('2026-11-28T12:00:00') })
    assert.equal(open.state, 'paused')
    assert.equal(open.percentUsed, 25)
  })
})

describe('edge cases (hub review, 2026-11-25)', () => {
  it('a pause across a weekend comes off in business time only and moves a day target by that much', () => {
    const start = utc('2026-11-26T10:00:00') // Thursday
    const target = { days: 3 } // → Tue 2026-12-01 17:30
    const pause = { startedAt: utc('2026-11-27T16:00:00'), endedAt: utc('2026-11-30T06:00:00') } // Fri 16:00 → Mon 06:00
    const before = slaClock({ start, target, now: pause.startedAt })
    const after = slaClock({ start, target, pauses: [pause], now: pause.endedAt })
    assert.equal(before.dueAt, '2026-12-01T17:30:00.000Z')
    // Paused business time: Fri 16:00-17:30 (90) + Mon 04:00-06:00 (120) = 210 minutes, the weekend not counted.
    assert.equal(after.dueAt, '2026-12-02T07:30:00.000Z')
    assert.equal(after.percentUsed, before.percentUsed)
    assert.equal(after.percentUsed, 40) // 1,170 of 2,880 business minutes
  })

  it('a span across the end of BST (Fri 23 Oct → Mon 26 Oct 2026) uses each day’s own window', () => {
    // Friday (BST) closes at 16:30 UTC; Monday (GMT) closes at 17:30 UTC.
    assert.equal(iso(addBusinessMinutes(utc('2026-10-23T16:00:00'), 4 * H)), '2026-10-26T07:30:00.000Z')
    assert.equal(businessMinutesBetween(utc('2026-10-23T00:00:00'), utc('2026-10-27T00:00:00')), 750 + 810)
    assert.equal(iso(addBusinessDays(utc('2026-10-23T10:00:00'), 1)), '2026-10-26T17:30:00.000Z')
    assert.equal(iso(addBusinessDays(utc('2026-10-22T10:00:00'), 1)), '2026-10-23T16:30:00.000Z')
    // P1 on the calendar clock crosses the change in real hours: 24 h is 24 h.
    assert.equal(iso(targetDueAt(utc('2026-10-24T12:00:00'), RESOLUTION_TARGET.P1)!), '2026-10-25T12:00:00.000Z')
  })

  it('a day target that starts on a Saturday counts from Monday', () => {
    const sat = utc('2026-11-28T12:00:00')
    assert.equal(iso(addBusinessDays(sat, 1)), '2026-11-30T17:30:00.000Z')
    assert.equal(iso(addBusinessDays(sat, 3)), '2026-12-02T17:30:00.000Z')
    const c = slaClock({ start: sat, target: { days: 1 }, now: utc('2026-11-30T04:00:00') })
    assert.equal(c.percentUsed, 0)
    assert.equal(c.state, 'running')
    assert.equal(c.dueAt, '2026-11-30T17:30:00.000Z')
  })
})
