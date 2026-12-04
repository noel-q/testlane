/**
 * WI-166: the shared pager's range text and hide rule.
 * Run: pnpm --filter @testlane/web test:pager-range
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatCount, pagerHidden, pagerRange } from './pager-range'

describe('pagerRange (WI-166)', () => {
  it('page 1 of a known total', () => {
    assert.equal(pagerRange({ page: 1, pageSize: 25, rowCount: 25, total: 30 }).text, '1–25 of 30')
  })
  it('an unknown total shows "of <to>+"', () => {
    assert.equal(pagerRange({ page: 2, pageSize: 25, rowCount: 25, total: null }).text, '26–50 of 50+')
  })
  it('a capped total shows "of <total>+" with the separator', () => {
    assert.equal(pagerRange({ page: 1, pageSize: 25, rowCount: 25, total: 10000, totalCapped: true }).text, '1–25 of 10,000+')
  })
  it('en-GB thousands separator above 999', () => {
    assert.match(pagerRange({ page: 1, pageSize: 25, rowCount: 25, total: 1234 }).text, /of 1,234$/)
    assert.equal(formatCount(999), '999')
    assert.equal(formatCount(1000), '1,000')
  })
  it('an offset-paged caller', () => {
    const r = pagerRange({ page: 3, pageSize: 50, offset: 100, rowCount: 50, total: 1234 })
    assert.equal(r.text, '101–150 of 1,234')
    assert.deepEqual([r.from, r.to], [101, 150])
  })
  it('an empty list', () => {
    assert.equal(pagerRange({ page: 1, pageSize: 25, rowCount: 0, total: 0 }).text, '0 of 0')
  })
  it('a short last page', () => {
    assert.equal(pagerRange({ page: 2, pageSize: 25, rowCount: 5, total: 30 }).text, '26–30 of 30')
  })
})

describe('pagerHidden (WI-166)', () => {
  it('hidden on page 1 with no rows and no next page', () => {
    assert.equal(pagerHidden({ page: 1, rowCount: 0, hasNext: false }), true)
  })
  it('shown when there is a next page', () => {
    assert.equal(pagerHidden({ page: 1, rowCount: 0, hasNext: true }), false)
  })
  it('shown when the caller keeps it', () => {
    assert.equal(pagerHidden({ page: 1, rowCount: 0, hasNext: false, hideWhenEmpty: false }), false)
  })
  it('shown with rows, or past page 1', () => {
    assert.equal(pagerHidden({ page: 1, rowCount: 3, hasNext: false }), false)
    assert.equal(pagerHidden({ page: 2, rowCount: 0, hasNext: false }), false)
  })
})
