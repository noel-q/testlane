/**
 * Unit tests for the result history builder (WI-95).
 * Run: node --import tsx --test src/import/result-history.spec.ts (from packages/db)
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertAscending, buildResultHistory, ResultHistoryOrderError } from './result-history'

const at = (iso: string) => new Date(iso)

describe('buildResultHistory', () => {
  it('chains from not_run, each event from the previous status', () => {
    const history = buildResultHistory([
      { status: 'fail', actorId: 'u1', at: at('2023-03-10T10:00:00Z') },
      { status: 'blocked', actorId: 'u2', at: at('2023-03-12T11:00:00Z') },
      { status: 'pass', actorId: 'u1', at: at('2023-03-14T09:30:00Z') },
    ])
    assert.deepEqual(
      history.events.map((e) => [e.fromStatus, e.toStatus, e.actorId]),
      [
        ['not_run', 'fail', 'u1'],
        ['fail', 'blocked', 'u2'],
        ['blocked', 'pass', 'u1'],
      ],
    )
    assert.deepEqual(history.final, { status: 'pass', executedBy: 'u1', executedAt: at('2023-03-14T09:30:00Z') })
  })

  it('takes a single item', () => {
    const history = buildResultHistory([{ status: 'pass', actorId: 'u1', at: at('2024-06-01T00:00:00Z') }])
    assert.equal(history.events.length, 1)
    assert.equal(history.events[0]!.fromStatus, 'not_run')
    assert.deepEqual(history.final, { status: 'pass', executedBy: 'u1', executedAt: at('2024-06-01T00:00:00Z') })
  })

  it('a last item not_run leaves no executor', () => {
    const history = buildResultHistory([
      { status: 'fail', actorId: 'u1', at: at('2023-01-01T00:00:00Z') },
      { status: 'not_run', actorId: 'u2', at: at('2023-01-02T00:00:00Z') },
    ])
    assert.deepEqual(history.events[1], { fromStatus: 'fail', toStatus: 'not_run', actorId: 'u2', at: at('2023-01-02T00:00:00Z') })
    assert.deepEqual(history.final, { status: 'not_run', executedBy: null, executedAt: null })
  })

  it('maps the skipped alias to skip', () => {
    const history = buildResultHistory([
      { status: 'skipped', actorId: 'u1', at: at('2023-01-01T00:00:00Z') },
      { status: 'pass', actorId: 'u1', at: at('2023-01-02T00:00:00Z') },
    ])
    assert.equal(history.events[0]!.toStatus, 'skip')
    assert.equal(history.events[1]!.fromStatus, 'skip')
  })

  it('allows equal times and keeps list order', () => {
    const history = buildResultHistory([
      { status: 'fail', actorId: 'u1', at: at('2023-01-01T00:00:00Z') },
      { status: 'pass', actorId: 'u2', at: at('2023-01-01T00:00:00Z') },
    ])
    assert.deepEqual(history.events.map((e) => e.toStatus), ['fail', 'pass'])
    assert.equal(history.final.status, 'pass')
  })

  it('refuses a descending time, naming the first offending item', () => {
    assert.throws(
      () =>
        buildResultHistory([
          { status: 'fail', actorId: 'u1', at: at('2023-01-01T00:00:00Z') },
          { status: 'pass', actorId: 'u1', at: at('2023-01-03T00:00:00Z') },
          { status: 'blocked', actorId: 'u1', at: at('2023-01-02T00:00:00Z') },
        ]),
      (err: unknown) => err instanceof ResultHistoryOrderError && err.index === 2,
    )
  })

  it('refuses an empty list', () => {
    assert.throws(() => buildResultHistory([]))
  })
})

describe('assertAscending', () => {
  it('passes an ascending list and an empty one', () => {
    assertAscending([])
    assertAscending([{ at: at('2023-01-01T00:00:00Z') }, { at: at('2023-01-01T00:00:00Z') }, { at: at('2023-01-02T00:00:00Z') }])
  })
})
