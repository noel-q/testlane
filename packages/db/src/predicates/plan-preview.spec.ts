/**
 * BUG-301: the plan query preview answers counts in full and at most `limit` ids per list (toPlanQueryPreview).
 * Run from packages/db: node --import tsx --test src/predicates/plan-preview.spec.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { toPlanQueryPreview, type PlanQueryResolution } from './plan-query'

const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `c${from + i}`)

describe('toPlanQueryPreview', () => {
  it('two groups of 1,500 and 300 cases sharing 100: total 1,700, counts 1,500 and 300, lists of 1,000, 1,000 and 300', () => {
    const a = ids(1, 1500) // c1..c1500
    const b = ids(1401, 300) // c1401..c1700: c1401..c1500 are shared
    const caseIds = [...a, ...ids(1501, 200)] // distinct, first-seen order
    const resolution: PlanQueryResolution = { caseIds, byQueryId: { a, b } }
    const preview = toPlanQueryPreview(resolution, 1000)
    assert.equal(preview.total, 1700)
    assert.deepEqual(preview.countsByQueryId, { a: 1500, b: 300 })
    assert.equal(preview.caseIds.length, 1000)
    assert.deepEqual(preview.caseIds, caseIds.slice(0, 1000), 'the first 1,000 of the resolved order')
    assert.equal(preview.byQueryId.a!.length, 1000)
    assert.deepEqual(preview.byQueryId.a, a.slice(0, 1000))
    assert.deepEqual(preview.byQueryId.b, b, 'a group under the limit comes back whole')
    assert.equal(preview.truncated, true)
  })

  it('a small resolution comes back whole with truncated false', () => {
    const resolution: PlanQueryResolution = { caseIds: ['c1', 'c2', 'c3'], byQueryId: { a: ['c1', 'c2'], b: ['c2', 'c3'] } }
    const preview = toPlanQueryPreview(resolution, 1000)
    assert.deepEqual(preview, { total: 3, countsByQueryId: { a: 2, b: 2 }, caseIds: ['c1', 'c2', 'c3'], byQueryId: resolution.byQueryId, truncated: false })
  })

  it('a group over the limit truncates even when the distinct total is under it', () => {
    const resolution: PlanQueryResolution = { caseIds: ids(1, 5), byQueryId: { a: ids(1, 5) } }
    const preview = toPlanQueryPreview(resolution, 4)
    assert.equal(preview.total, 5)
    assert.equal(preview.caseIds.length, 4)
    assert.equal(preview.truncated, true)
  })

  it('an empty resolution', () => {
    assert.deepEqual(toPlanQueryPreview({ caseIds: [], byQueryId: {} }, 1000), { total: 0, countsByQueryId: {}, caseIds: [], byQueryId: {}, truncated: false })
  })
})
