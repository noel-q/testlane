/**
 * Scheduled-run next-slot rule (WI-39).
 * Run from packages/db:
 *   node --import tsx --test src/scheduler/schedule-slots.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { addScheduleStep, nextScheduleSlot, slotDateLabel } from './schedule-slots'

const iso = (s: string) => new Date(s)

describe('nextScheduleSlot', () => {
  it('once has no next slot (the schedule deactivates)', () => {
    assert.equal(nextScheduleSlot(iso('2026-10-08T09:00:00Z'), 'once', iso('2026-10-08T10:00:00Z')), null)
  })

  it('daily three days overdue gives the next future slot', () => {
    const due = iso('2026-10-05T09:00:00Z')
    const now = iso('2026-10-08T10:00:00Z')
    assert.equal(nextScheduleSlot(due, 'daily', now)?.toISOString(), '2026-10-09T09:00:00.000Z')
  })

  it('daily due right now moves one day', () => {
    const due = iso('2026-10-08T09:00:00Z')
    assert.equal(nextScheduleSlot(due, 'daily', due)?.toISOString(), '2026-10-09T09:00:00.000Z')
  })

  it('weekly adds seven days, skipping past slots', () => {
    assert.equal(
      nextScheduleSlot(iso('2026-10-01T09:00:00Z'), 'weekly', iso('2026-10-02T00:00:00Z'))?.toISOString(),
      '2026-10-08T09:00:00.000Z',
    )
    assert.equal(
      nextScheduleSlot(iso('2026-09-01T09:00:00Z'), 'weekly', iso('2026-10-02T00:00:00Z'))?.toISOString(),
      '2026-10-06T09:00:00.000Z',
    )
  })

  it('monthly from 2026-01-31 gives 2026-02-28, then 2026-03-28', () => {
    const feb = addScheduleStep(iso('2026-01-31T09:00:00Z'), 'monthly')
    assert.equal(feb?.toISOString(), '2026-02-28T09:00:00.000Z')
    const mar = addScheduleStep(feb!, 'monthly')
    assert.equal(mar?.toISOString(), '2026-03-28T09:00:00.000Z')
    assert.equal(
      nextScheduleSlot(iso('2026-01-31T09:00:00Z'), 'monthly', iso('2026-02-01T00:00:00Z'))?.toISOString(),
      '2026-02-28T09:00:00.000Z',
    )
  })

  it('monthly keeps the day when the next month has it, across a year end', () => {
    assert.equal(addScheduleStep(iso('2026-12-15T09:00:00Z'), 'monthly')?.toISOString(), '2027-01-15T09:00:00.000Z')
    assert.equal(addScheduleStep(iso('2028-01-31T09:00:00Z'), 'monthly')?.toISOString(), '2028-02-29T09:00:00.000Z')
  })
})

describe('slotDateLabel', () => {
  it('is the UTC date of the slot', () => {
    assert.equal(slotDateLabel(iso('2026-10-08T23:30:00Z')), '2026-10-08')
  })
})
