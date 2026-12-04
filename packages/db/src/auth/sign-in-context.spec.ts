/**
 * BUG-254: signInContext keeps only a checked client address, and still caps the user agent.
 *   pnpm --filter @testlane/db test:rate-limit
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { signInContext, USER_AGENT_MAX } from './sign-in-context'

describe('signInContext', () => {
  const ua = 'Mozilla/5.0 (Macintosh)'

  it('keeps a valid address', () => {
    assert.equal(signInContext('203.0.113.10', ua).ip, '203.0.113.10')
  })

  it('turns unknown and anything that is not an address into null', () => {
    assert.equal(signInContext('unknown', ua).ip, null)
    assert.equal(signInContext('x'.repeat(5000), ua).ip, null)
    assert.equal(signInContext(null, ua).ip, null)
  })

  it('still caps the user agent', () => {
    assert.equal(signInContext('::1', 'u'.repeat(USER_AGENT_MAX + 50)).userAgent?.length, USER_AGENT_MAX)
    assert.equal(signInContext('::1', ua).userAgent, ua)
  })
})
