/**
 * Pure SSO UI helpers (IAM-03). No live CAS / browser.
 * Run from apps/web:
 *   node --import tsx --test src/lib/auth/cas/cas-client.spec.ts src/lib/auth/sanitize-callback-url.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { shouldAutoRedirectToCas } from './cas-client'

describe('shouldAutoRedirectToCas', () => {
  const loginUrl = 'https://stg-signin.example.test/cas/login?service=https://testlane.test/auth/cas/callback'

  it('redirects only when enabled + autoRedirect + loginUrl + not bypassed', () => {
    assert.equal(
      shouldAutoRedirectToCas(
        { enabled: true, autoRedirect: true, loginUrl },
        false,
      ),
      true,
    )
  })

  it('does not redirect when bypassed', () => {
    assert.equal(
      shouldAutoRedirectToCas(
        { enabled: true, autoRedirect: true, loginUrl },
        true,
      ),
      false,
    )
  })

  it('does not redirect when autoRedirect is false', () => {
    assert.equal(
      shouldAutoRedirectToCas(
        { enabled: true, autoRedirect: false, loginUrl },
        false,
      ),
      false,
    )
  })

  it('does not redirect when CAS disabled or loginUrl missing', () => {
    assert.equal(
      shouldAutoRedirectToCas(
        { enabled: false, autoRedirect: true, loginUrl },
        false,
      ),
      false,
    )
    assert.equal(
      shouldAutoRedirectToCas(
        { enabled: true, autoRedirect: true, loginUrl: null },
        false,
      ),
      false,
    )
  })
})
