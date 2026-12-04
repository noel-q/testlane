/**
 * WI-177 (task-01 D7): the parts of a Testiny import the user can leave out, and the one rule every phase reads.
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { importIncludes, TESTINY_INCLUDE_DEFAULTS, TESTINY_INCLUDE_PARTS } from './include'

describe('importIncludes (WI-177, D7)', () => {
  it('defaults every part on, history included (D-F)', () => {
    assert.deepEqual(TESTINY_INCLUDE_DEFAULTS, { comments: true, links: true, plans: true, milestones: true, attachments: true, history: true })
    for (const part of TESTINY_INCLUDE_PARTS) {
      assert.equal(importIncludes({}, part), TESTINY_INCLUDE_DEFAULTS[part], `${part} with no options`)
      assert.equal(importIncludes({ options: {} }, part), TESTINY_INCLUDE_DEFAULTS[part], `${part} with no include`)
      assert.equal(importIncludes(undefined, part), TESTINY_INCLUDE_DEFAULTS[part], `${part} with no payload`)
    }
  })

  it("takes the start's choice for a part it names, and the default for the rest", () => {
    const payload = { options: { include: { comments: false, history: false } } }
    assert.equal(importIncludes(payload, 'comments'), false)
    assert.equal(importIncludes(payload, 'history'), false)
    assert.equal(importIncludes(payload, 'links'), true)
    assert.equal(importIncludes(payload, 'attachments'), true)
  })
})
