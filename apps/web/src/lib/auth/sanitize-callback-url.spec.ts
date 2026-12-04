/**
 * GLOB-19 callback URL sanitization (shared by LoginScreen + CAS callback).
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { sanitizeCallbackUrl } from './sanitize-callback-url'

describe('sanitizeCallbackUrl', () => {
  it('accepts same-origin relative paths', () => {
    const out = sanitizeCallbackUrl('/DP/dashboard')
    assert.equal(out, '/DP/dashboard')
  })

  it('rejects absolute and protocol-relative URLs', () => {
    const abs = sanitizeCallbackUrl('https://evil.example/phish')
    const proto = sanitizeCallbackUrl('//evil.example/phish')
    assert.equal(abs.includes('evil'), false)
    assert.equal(proto.includes('evil'), false)
    assert.ok(abs.startsWith('/'))
    assert.ok(proto.startsWith('/'))
  })

  // BUG-253: browsers read `\` as `/` and drop tabs and newlines, so these all become another host.
  const REFUSED = [
    '/\\evil.example',
    '/\\\\evil.example',
    '\\/evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/ /evil.example',
    '//evil.example',
    '///evil.example',
    'https://evil.example',
    'javascript:alert(1)',
    'evil.example',
    // Dot segments resolve to a `//` path after parsing (review of !121).
    '/..//evil.example',
    '/.//evil.example',
    '/%2e%2e//evil.example',
    '/%2e//evil.example',
    '/a/..//evil.example',
  ]
  for (const raw of REFUSED) {
    it(`refuses ${JSON.stringify(raw)}`, () => {
      const out = sanitizeCallbackUrl(raw)
      assert.equal(out.includes('evil'), false)
      assert.match(out, /^\/[A-Z0-9-]+\/dashboard$/)
    })
  }

  for (const raw of ['/DP/dashboard', '/DP/testcases?folder=abc#top', '/admin', '/account', '/DP/testruns?run=RUN-0001']) {
    it(`accepts ${raw} unchanged`, () => {
      assert.equal(sanitizeCallbackUrl(raw), raw)
    })
  }

  it('keeps a percent-encoded backslash as a path on Testlane', () => {
    assert.equal(sanitizeCallbackUrl('/%5Cevil.example'), '/%5Cevil.example')
  })

  it('falls back when raw is null', () => {
    const out = sanitizeCallbackUrl(null)
    assert.ok(out.startsWith('/'))
    assert.match(out, /dashboard/)
  })
})
