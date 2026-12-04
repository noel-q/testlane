import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SlaClock } from '@testlane/db/support/contract'
import { formatSpan, slaChipView } from './sla-chip'

const NOW = new Date('2026-11-25T12:00:00Z')
const HOUR = 3_600_000
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString()
const running = (pct: number, dueInMs = 5 * HOUR): SlaClock => ({ state: 'running', dueAt: at(dueInMs), percentUsed: pct, metAt: null })
const met: SlaClock = { state: 'met', dueAt: at(-HOUR), percentUsed: 40, metAt: at(-2 * HOUR) }

describe('the SLA chip colour comes from the server (N-WI-22)', () => {
  it('74% is neutral', () => {
    assert.equal(slaChipView({ firstResponse: running(74), resolution: running(10) }, 'P2', NOW)!.tone, 'neutral')
  })
  it('75% is amber', () => {
    assert.equal(slaChipView({ firstResponse: running(75), resolution: running(10) }, 'P2', NOW)!.tone, 'amber')
  })
  it('breached is red and says how long overdue', () => {
    const view = slaChipView(
      { firstResponse: { state: 'breached', dueAt: at(-2 * HOUR), percentUsed: 140, metAt: null }, resolution: running(30) },
      'P2',
      NOW,
    )!
    assert.equal(view.tone, 'red')
    assert.equal(view.label, 'P2 · 2h overdue')
  })
  it('a breached state is red even when percentUsed says less (never recomputed)', () => {
    const view = slaChipView({ firstResponse: { state: 'breached', dueAt: at(HOUR), percentUsed: 10, metAt: null }, resolution: running(5) }, 'P1', NOW)!
    assert.equal(view.tone, 'red')
  })
})

describe('the SLA chip label (N-WI-22)', () => {
  it('P5 with no resolution target says "no target"', () => {
    const view = slaChipView({ firstResponse: met, resolution: { state: 'none', dueAt: null, percentUsed: null, metAt: null } }, 'P5', NOW)!
    assert.equal(view.label, 'P5 · no target')
    assert.equal(view.tone, 'neutral')
  })
  it('a paused clock says paused', () => {
    const view = slaChipView({ firstResponse: met, resolution: { state: 'paused', dueAt: at(30 * HOUR), percentUsed: 50, metAt: null } }, 'P3', NOW)!
    assert.equal(view.label, 'P3 · paused')
  })
  it('a met resolution says met', () => {
    const view = slaChipView({ firstResponse: met, resolution: { ...met } }, 'P1', NOW)!
    assert.equal(view.label, 'P1 · met')
  })
  it('shows the first-response clock until it is met', () => {
    const view = slaChipView({ firstResponse: running(20, 3 * HOUR), resolution: running(5, 76 * HOUR) }, 'P2', NOW)!
    assert.equal(view.clock, 'first_response')
    assert.equal(view.label, 'P2 · due in 3h')
  })
  it('then the resolution clock', () => {
    const view = slaChipView({ firstResponse: met, resolution: running(20, 76 * HOUR) }, 'P2', NOW)!
    assert.equal(view.clock, 'resolution')
    assert.equal(view.label, 'P2 · due in 3d 4h')
  })
})

describe('formatSpan', () => {
  it('drops zero parts and keeps two units', () => {
    assert.equal(formatSpan(2 * HOUR), '2h')
    assert.equal(formatSpan(2 * HOUR + 15 * 60_000), '2h 15m')
    assert.equal(formatSpan(48 * HOUR), '2d')
    assert.equal(formatSpan(30_000), '1m')
  })
})

describe('targets and stopped clocks (N-WI-22, Noel 2026-11-25)', () => {
  it('a P1 on the calendar clock reads its due time like any other (the server counts the target)', () => {
    // Saturday 12:00 UTC: a calendar-hours P1 is due 4h later, a weekend business-hours target would not be.
    const sat = new Date('2026-11-28T12:00:00Z')
    const view = slaChipView({ firstResponse: { state: 'running', dueAt: '2026-11-28T16:00:00Z', percentUsed: 0, metAt: null }, resolution: running(0) }, 'P1', sat)
    assert.equal(view!.label, 'P1 · due in 4h')
  })
  it('closed and cancelled tickets show no chip', () => {
    const none: SlaClock = { state: 'none', dueAt: null, percentUsed: null, metAt: null }
    assert.equal(slaChipView({ firstResponse: none, resolution: none }, 'P2', NOW, 'closed'), null)
    assert.equal(slaChipView({ firstResponse: running(80), resolution: running(10) }, 'P2', NOW, 'cancelled'), null)
  })
  it('an open ticket still shows its chip', () => {
    assert.notEqual(slaChipView({ firstResponse: running(10), resolution: running(10) }, 'P2', NOW, 'open'), null)
  })
})

describe('a late first response (!302 review)', () => {
  it('moves on to the resolution clock once staff replied late (breached, metAt set)', () => {
    const late: SlaClock = { state: 'breached', dueAt: at(-5 * HOUR), percentUsed: 160, metAt: at(-2 * HOUR) }
    const view = slaChipView({ firstResponse: late, resolution: running(30, 50 * HOUR) }, 'P2', NOW)!
    assert.equal(view.clock, 'resolution')
    assert.equal(view.label, 'P2 · due in 2d 2h')
    assert.equal(view.tone, 'neutral')
  })
  it('a breached first response with no reply yet stays on the first-response clock, red', () => {
    const view = slaChipView({ firstResponse: { state: 'breached', dueAt: at(-HOUR), percentUsed: 120, metAt: null }, resolution: running(30) }, 'P2', NOW)!
    assert.equal(view.clock, 'first_response')
    assert.equal(view.tone, 'red')
  })
})
