/**
 * Sign-in rate limit unit tests (BUG-184), and the two stores and their eviction (BUG-278).
 * Run from packages/db:
 *   pnpm test:rate-limit   (node --import tsx --test src/auth/rate-limit.spec.ts)
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  ACCOUNT_FAILURE_LIMIT,
  ADDRESS_FAILURE_LIMIT,
  assertNotLimited,
  assertSigninAllowed,
  assertWithinRateLimit,
  clearAuthRateLimits,
  clearLimit,
  clearSigninFailures,
  clientIpFromHeaders,
  clientIpFromRequest,
  CLIENT_IP_MAX,
  failureCount,
  INVITE_DETAILS_LIMIT,
  normaliseClientIp,
  RATE_LIMIT_MAX_KEYS,
  RateLimitError,
  rateLimitStoreSizes,
  recordFailure,
  recordSigninFailure,
  SIGNIN_IP_LIMIT_ENFORCED,
} from './rate-limit'

const requestWith = (headers: Record<string, string>) => new Request('http://localhost/api/auth/login-probe', { headers })

describe('failure-only limits', () => {
  beforeEach(() => clearAuthRateLimits())

  it('limits an account after ACCOUNT_FAILURE_LIMIT (10) failures, and only failures count', () => {
    assert.equal(ACCOUNT_FAILURE_LIMIT, 10)
    for (let i = 0; i < 25; i += 1) assertSigninAllowed('user@example.test', '198.51.100.7') // checks alone never count
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT - 1; i += 1) recordSigninFailure('User@Example.test', '198.51.100.7')
    assert.doesNotThrow(() => assertSigninAllowed('user@example.test', '198.51.100.7'))
    recordSigninFailure('user@example.test', '198.51.100.7')
    assert.throws(() => assertSigninAllowed('user@example.test', '198.51.100.7'), RateLimitError)
    assert.throws(() => assertSigninAllowed(' USER@example.test ', '203.0.113.99'), RateLimitError, 'any address, any case')
    assert.doesNotThrow(() => assertSigninAllowed('other@example.test', '198.51.100.7'), 'other accounts unaffected')
  })

  it('a success clears the account counter', () => {
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i += 1) recordSigninFailure('user@example.test', '198.51.100.7')
    assert.throws(() => assertSigninAllowed('user@example.test', '198.51.100.7'), RateLimitError)
    clearSigninFailures('USER@example.test')
    assert.doesNotThrow(() => assertSigninAllowed('user@example.test', '198.51.100.7'))
    assert.equal(failureCount('signin:acct:user@example.test'), 0)
    assert.equal(failureCount('signin:ip:198.51.100.7'), ACCOUNT_FAILURE_LIMIT, 'address count is not cleared by a success')
  })

  it('assertNotLimited / recordFailure / clearLimit work on any key (pwchange)', () => {
    const key = 'pwchange:acct:01USER'
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i += 1) recordFailure(key)
    assert.throws(() => assertNotLimited(key, ACCOUNT_FAILURE_LIMIT), RateLimitError)
    clearLimit(key)
    assert.doesNotThrow(() => assertNotLimited(key, ACCOUNT_FAILURE_LIMIT))
  })
})

describe('address limit (count-and-log this release)', () => {
  const warnings: unknown[][] = []
  const originalWarn = console.warn
  const originalDebug = console.debug
  beforeEach(() => {
    clearAuthRateLimits()
    warnings.length = 0
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    console.debug = () => {}
  })
  afterEach(() => {
    console.warn = originalWarn
    console.debug = originalDebug
  })

  it('counts failures across accounts and logs without refusing while SIGNIN_IP_LIMIT_ENFORCED is false', () => {
    assert.equal(SIGNIN_IP_LIMIT_ENFORCED, false)
    assert.equal(ADDRESS_FAILURE_LIMIT, 50)
    for (let i = 0; i < ADDRESS_FAILURE_LIMIT; i += 1) recordSigninFailure(`user${i}@example.test`, '203.0.113.10')
    assert.equal(failureCount('signin:ip:203.0.113.10'), ADDRESS_FAILURE_LIMIT)
    assert.doesNotThrow(() => assertSigninAllowed('fresh@example.test', '203.0.113.10'))
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0][0], '[testlane] signin address limit would refuse')
    assert.deepEqual(warnings[0][1], { key: 'signin:ip:203.0.113.10', count: ADDRESS_FAILURE_LIMIT })
  })

  it('never counts or checks signin:ip:unknown', () => {
    for (let i = 0; i < ADDRESS_FAILURE_LIMIT + 5; i += 1) recordSigninFailure(`user${i}@example.test`, 'unknown')
    assert.equal(failureCount('signin:ip:unknown'), 0)
    assertSigninAllowed('fresh@example.test', 'unknown')
    assert.equal(warnings.length, 0)
  })
})

describe('client address: last X-Forwarded-For entry', () => {
  beforeEach(() => clearAuthRateLimits())

  it('a changed first entry does not change the key', () => {
    const a = clientIpFromRequest(requestWith({ 'x-forwarded-for': '1.1.1.1, 203.0.113.10' }))
    const b = clientIpFromRequest(requestWith({ 'x-forwarded-for': '9.9.9.9, 203.0.113.10' }))
    const c = clientIpFromRequest(requestWith({ 'x-forwarded-for': '5.5.5.5,8.8.8.8 , 203.0.113.10' }))
    assert.equal(a, '203.0.113.10')
    assert.equal(b, '203.0.113.10')
    assert.equal(c, '203.0.113.10')
    for (const forged of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
      recordSigninFailure('user@example.test', clientIpFromRequest(requestWith({ 'x-forwarded-for': `${forged}, 203.0.113.10` })))
    }
    assert.equal(failureCount('signin:ip:203.0.113.10'), 3)
    assert.equal(failureCount('signin:ip:1.1.1.1'), 0)
  })

  it('falls back to X-Real-IP, then unknown', () => {
    assert.equal(clientIpFromRequest(requestWith({ 'x-real-ip': ' 198.51.100.4 ' })), '198.51.100.4')
    assert.equal(clientIpFromRequest(requestWith({})), 'unknown')
  })

  it('clientIpFromHeaders reads a plain header record (NextAuth req.headers)', () => {
    assert.equal(clientIpFromHeaders({ 'x-forwarded-for': '7.7.7.7, 203.0.113.10' }), '203.0.113.10')
    assert.equal(clientIpFromHeaders({ 'x-forwarded-for': ['7.7.7.7', '203.0.113.10'] }), '203.0.113.10')
    assert.equal(clientIpFromHeaders({ 'x-real-ip': '198.51.100.4' }), '198.51.100.4')
    assert.equal(clientIpFromHeaders(undefined), 'unknown')
  })
})

describe('client address: shape and length (BUG-254)', () => {
  it('keeps IPv4 and IPv6 addresses', () => {
    for (const ip of ['203.0.113.10', '0.0.0.0', '::1', '2001:db8::1', '::ffff:192.0.2.1', 'fe80::1%eth0']) {
      assert.equal(normaliseClientIp(ip), ip)
    }
    assert.equal(normaliseClientIp(' 203.0.113.10 '), '203.0.113.10')
  })

  it('drops anything else', () => {
    const longV6 = `2001:${'0db8:'.repeat(12)}1`
    assert.ok(longV6.length > CLIENT_IP_MAX)
    for (const raw of ['256.1.1.1', '1.2.3', '1.2.3.4:443', '[::1]', 'example.com', '<script>', longV6, 'a'.repeat(10_000), '', 'unknown', null, undefined]) {
      assert.equal(normaliseClientIp(raw), null, String(raw).slice(0, 40))
    }
  })

  it('through the headers: an invalid value counts as no address and never promotes X-Real-IP', () => {
    assert.equal(clientIpFromRequest(requestWith({ 'x-forwarded-for': '203.0.113.10, not-an-ip' })), 'unknown')
    assert.equal(clientIpFromRequest(requestWith({ 'x-forwarded-for': 'a'.repeat(600), 'x-real-ip': '198.51.100.4' })), 'unknown')
    assert.equal(clientIpFromRequest(requestWith({ 'x-real-ip': '198.51.100.4' })), '198.51.100.4')
    assert.equal(clientIpFromHeaders({ 'x-forwarded-for': `1.1.1.1, ${'a'.repeat(600)}` }), 'unknown')
  })
})

describe('stores and eviction (BUG-278)', () => {
  const originalDebug = console.debug
  beforeEach(() => {
    clearAuthRateLimits()
    console.debug = () => {}
  })
  afterEach(() => {
    console.debug = originalDebug
  })

  it('token keys can\'t evict sign-in counters', () => {
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i += 1) recordSigninFailure('victim@example.test', '203.0.113.10')
    for (let i = 0; i < RATE_LIMIT_MAX_KEYS + 50; i += 1) {
      const key = i % 10 === 1 ? `consume:203.0.113.10:junk${i}` : i % 10 === 2 ? `forgot:203.0.113.10:junk${i}@example.test` : `invite-details:203.0.113.10:junk${i}`
      assertWithinRateLimit(key)
    }
    assert.throws(() => assertSigninAllowed('victim@example.test', '203.0.113.10'), RateLimitError)
    assert.equal(failureCount('signin:acct:victim@example.test'), ACCOUNT_FAILURE_LIMIT)
  })

  it('a full failure store drops the lowest count, not the oldest', () => {
    for (let i = 0; i < 3; i += 1) recordFailure('signin:acct:victim@example.test')
    for (let i = 0; i < RATE_LIMIT_MAX_KEYS + 50; i += 1) recordFailure(`signin:acct:junk${i}@example.test`)
    assert.equal(failureCount('signin:acct:victim@example.test'), 3)
    assert.equal(failureCount('signin:acct:junk0@example.test'), 0)
    assert.ok(rateLimitStoreSizes().failures <= RATE_LIMIT_MAX_KEYS)
  })

  it('updating an existing key in a full store evicts nothing', () => {
    for (let i = 0; i < RATE_LIMIT_MAX_KEYS; i += 1) recordFailure(`signin:acct:fill${i}@example.test`)
    assert.equal(rateLimitStoreSizes().failures, RATE_LIMIT_MAX_KEYS)
    assert.equal(recordFailure(`signin:acct:fill${RATE_LIMIT_MAX_KEYS - 1}@example.test`), 2)
    assert.equal(rateLimitStoreSizes().failures, RATE_LIMIT_MAX_KEYS)
    assert.equal(failureCount('signin:acct:fill0@example.test'), 1)
  })

  it('the request store is capped too', () => {
    for (let i = 0; i < RATE_LIMIT_MAX_KEYS + 50; i += 1) assertWithinRateLimit(`invite-details:203.0.113.10:junk${i}`)
    assert.ok(rateLimitStoreSizes().requests <= RATE_LIMIT_MAX_KEYS)
    assert.equal(rateLimitStoreSizes().failures, 0)
  })

  it('invite details allow 30', () => {
    assert.equal(INVITE_DETAILS_LIMIT, 30)
    const key = 'invite-details:203.0.113.10:abcdefghijklmnop'
    for (let i = 0; i < INVITE_DETAILS_LIMIT; i += 1) assert.doesNotThrow(() => assertWithinRateLimit(key, INVITE_DETAILS_LIMIT))
    assert.throws(() => assertWithinRateLimit(key, INVITE_DETAILS_LIMIT), RateLimitError)
    assert.doesNotThrow(() => assertWithinRateLimit('invite-details:198.51.100.4:abcdefghijklmnop', INVITE_DETAILS_LIMIT))
  })

  it('the default stays 5', () => {
    const key = 'forgot:203.0.113.10:user@example.test'
    for (let i = 0; i < 5; i += 1) assert.doesNotThrow(() => assertWithinRateLimit(key))
    assert.throws(() => assertWithinRateLimit(key), RateLimitError)
  })

  it('clearAuthRateLimits clears both', () => {
    recordFailure('signin:acct:user@example.test')
    assertWithinRateLimit('forgot:203.0.113.10:user@example.test')
    assert.deepEqual(rateLimitStoreSizes(), { failures: 1, requests: 1 })
    clearAuthRateLimits()
    assert.deepEqual(rateLimitStoreSizes(), { failures: 0, requests: 0 })
  })
})
