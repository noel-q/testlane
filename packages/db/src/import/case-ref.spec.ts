/**
 * Unit tests for the explicit case reference parser (WI-93).
 * Run: node --import tsx --test src/import/case-ref.spec.ts (from packages/db)
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseCaseRef } from './case-ref'

describe('parseCaseRef', () => {
  it('parses a canonical ref', () => {
    assert.deepEqual(parseCaseRef('TC-5000'), { ok: true, ref: 'TC-5000', number: 5000 })
    assert.deepEqual(parseCaseRef('TC-1'), { ok: true, ref: 'TC-1', number: 1 })
  })

  it('accepts nine digits, up to TC-999999999', () => {
    assert.deepEqual(parseCaseRef('TC-999999999'), { ok: true, ref: 'TC-999999999', number: 999999999 })
  })

  for (const raw of ['TC-0', 'TC-abc', 'TC-0005', '5000', 'tc-5', 'TC-', 'TC-5 ', ' TC-5', 'TC--5', 'TC-1.5']) {
    it(`rejects ${JSON.stringify(raw)}`, () => {
      assert.equal(parseCaseRef(raw).ok, false)
    })
  }

  it('rejects ten digits or more (the counter must keep room above an imported ref)', () => {
    assert.equal(parseCaseRef('TC-1000000000').ok, false)
    assert.equal(parseCaseRef('TC-4294967294').ok, false)
    assert.equal(parseCaseRef('TC-9999999999').ok, false)
    assert.equal(parseCaseRef('TC-12345678901').ok, false)
    assert.equal(parseCaseRef(`TC-${Number.MAX_SAFE_INTEGER + 2}`).ok, false)
  })
})
