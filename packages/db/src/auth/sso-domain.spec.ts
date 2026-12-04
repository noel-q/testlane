/**
 * SSO domain / invite-path unit tests (IAM-05).
 * Run from packages/db:
 *   node --import tsx --test src/auth/sso-domain.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BASELINE_SSO_DOMAINS,
  isSsoEmailDomain,
  isSsoManagedInviteEmail,
  mergeSsoDomains,
  parseSsoDomainsJson,
  planInviteAuthPath,
} from './sso-domain'

describe('parseSsoDomainsJson / mergeSsoDomains', () => {
  it('merges extras onto baseline and never drops baseline', () => {
    const merged = mergeSsoDomains(parseSsoDomainsJson('["extra.example.net"]'))
    for (const d of BASELINE_SSO_DOMAINS) {
      assert.ok(merged.includes(d), `missing baseline ${d}`)
    }
    assert.ok(merged.includes('extra.example.net'))
  })

  it('returns [] for invalid JSON', () => {
    assert.deepEqual(parseSsoDomainsJson('not-json'), [])
    assert.deepEqual(parseSsoDomainsJson(''), [])
  })
})

describe('isSsoEmailDomain', () => {
  const domains = mergeSsoDomains([])
  it('matches baseline domains case-insensitively', () => {
    assert.equal(isSsoEmailDomain('Ada@example.com', domains), true)
    assert.equal(isSsoEmailDomain('x@example.net', domains), false)
  })
})

describe('planInviteAuthPath', () => {
  it('is password when CAS is off (dark / regression)', () => {
    const env = { CAS_ENABLED: undefined }
    assert.equal(planInviteAuthPath('ada@example.com', env), 'password')
    assert.equal(planInviteAuthPath('local@example.net', env), 'password')
    assert.equal(isSsoManagedInviteEmail('ada@example.com', env), false)
  })

  it('is sso when CAS is on and domain is managed', () => {
    const env = { CAS_ENABLED: 'true' }
    assert.equal(planInviteAuthPath('ada@example.com', env), 'sso')
    assert.equal(isSsoManagedInviteEmail('ADA@Example.com', env), true)
  })

  it('rejects non-SSO domains when CAS is on', () => {
    const env = { CAS_ENABLED: 'true' }
    assert.equal(planInviteAuthPath('contractor@example.net', env), 'reject_non_sso')
  })
})
