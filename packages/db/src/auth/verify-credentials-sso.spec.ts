/**
 * SSO break-glass enforcement unit tests (IAM-02).
 * Run from packages/db:
 *   node --import tsx --test src/auth/verify-credentials-sso.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ids } from '../seed/ids'
import {
  breakGlassGrantMetadata,
  evaluateSsoPasswordGate,
  isBreakGlassUserId,
  readCasEnabledEnv,
  ssoEnforcedFailureMetadata,
} from './verify-credentials'

const BREAK_GLASS_ID = ids.users.demoAdmin
const ORDINARY_ID = '01ORDINARYUSER000000000001'

describe('readCasEnabledEnv', () => {
  it('is false when unset or empty (dark by default)', () => {
    assert.equal(readCasEnabledEnv({}), false)
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: '' }), false)
  })

  it('accepts 1 / true / yes case-insensitively', () => {
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: '1' }), true)
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: 'true' }), true)
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: 'TRUE' }), true)
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: 'yes' }), true)
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: 'Yes' }), true)
  })

  it('rejects other values', () => {
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: '0' }), false)
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: 'false' }), false)
    assert.equal(readCasEnabledEnv({ CAS_ENABLED: 'on' }), false)
  })
})

describe('isBreakGlassUserId', () => {
  it('matches DEMO_ADMIN_USER_ID only', () => {
    assert.equal(isBreakGlassUserId(BREAK_GLASS_ID), true)
    assert.equal(isBreakGlassUserId(ORDINARY_ID), false)
    assert.equal(isBreakGlassUserId(''), false)
  })
})

describe('evaluateSsoPasswordGate', () => {
  it('allows every account when CAS is off', () => {
    assert.deepEqual(evaluateSsoPasswordGate(false, BREAK_GLASS_ID), {
      action: 'allow',
    })
    assert.deepEqual(evaluateSsoPasswordGate(false, ORDINARY_ID), {
      action: 'allow',
    })
  })

  it('allows break-glass account when CAS is on', () => {
    assert.deepEqual(evaluateSsoPasswordGate(true, BREAK_GLASS_ID), {
      action: 'allow_break_glass',
    })
  })

  it('rejects ordinary accounts when CAS is on', () => {
    assert.deepEqual(evaluateSsoPasswordGate(true, ORDINARY_ID), {
      action: 'reject',
      reason: 'sso_enforced',
    })
  })
})

describe('audit metadata shapes', () => {
  it('rejection metadata uses method password + sso_enforced + precise failureReason', () => {
    const meta = ssoEnforcedFailureMetadata('user@example.com')
    assert.equal(meta.method, 'password')
    assert.equal(meta.reason, 'sso_enforced')
    assert.equal(meta.email, 'user@example.com')
    assert.match(meta.failureReason, /SSO/i)
    assert.match(meta.failureReason, /Password login is disabled/i)
  })

  it('break-glass grant metadata sets breakGlass true with method password', () => {
    const meta = breakGlassGrantMetadata('demo@example.com')
    assert.deepEqual(meta, {
      method: 'password',
      email: 'demo@example.com',
      breakGlass: true,
    })
  })
})
