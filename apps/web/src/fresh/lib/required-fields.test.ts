/**
 * WI-172: the case forms' empty-required rule, the same as the server's.
 * Run: pnpm --filter @testlane/web test:required-fields
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isRequiredValueMissing, missingRequiredFieldIds } from './required-fields'

const required = { id: 'r', required: true }
const optional = { id: 'o', required: false }

describe('isRequiredValueMissing (WI-172)', () => {
  it('every empty form is missing for a required field', () => {
    for (const value of [undefined, null, '', '   ', '\t \n', []]) {
      assert.equal(isRequiredValueMissing(required, value), true, JSON.stringify(value))
    }
  })

  it('false (Boolean No), "0" and a picked option are values', () => {
    for (const value of [false, true, '0', ['A'], 'x', ' x ']) {
      assert.equal(isRequiredValueMissing(required, value), false, JSON.stringify(value))
    }
  })

  it('a field that is not required is never missing', () => {
    for (const value of [undefined, null, '', '   ', [], 'x']) {
      assert.equal(isRequiredValueMissing(optional, value), false, JSON.stringify(value))
    }
  })
})

describe('missingRequiredFieldIds (WI-172)', () => {
  it("keeps the fields' order and skips filled and optional fields", () => {
    const fields = [
      { id: 'c', required: true },
      { id: 'a', required: true },
      { id: 'o', required: false },
      { id: 'b', required: true },
      { id: 'd', required: true },
    ]
    assert.deepEqual(missingRequiredFieldIds(fields, { a: '  ', b: ['x'], d: [] }), ['c', 'a', 'd'])
  })

  it('treats no values at all as every required field missing', () => {
    assert.deepEqual(missingRequiredFieldIds([required, optional], undefined), ['r'])
  })
})
