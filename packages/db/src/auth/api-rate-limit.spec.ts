/**
 * Request budgets for valid API tokens (WI-189).
 * Run from packages/db: pnpm test:api-token
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { RateLimitError } from './rate-limit'
import {
  API_RATE_LIMIT_MAX_KEYS,
  ApiRateLimitError,
  apiRateLimitBudgets,
  apiRateLimitStoreSize,
  assertApiRequestAllowed,
  resetApiRateLimits,
} from './api-rate-limit'

const ENV_NAMES = [
  'API_TOKEN_REQUESTS_PER_MINUTE',
  'API_TOKEN_WRITES_PER_MINUTE',
  'API_ADDRESS_REQUESTS_PER_MINUTE',
] as const
const NOW = 1_700_000_000_000

function send(times: number, input: { tokenId: string; ip: string; method: string; now?: number }) {
  for (let i = 0; i < times; i += 1) assertApiRequestAllowed({ now: NOW, ...input })
}

function refusal(fn: () => void): ApiRateLimitError {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof ApiRateLimitError)
    return err
  }
  assert.fail('expected an ApiRateLimitError')
}

const saved: Partial<Record<(typeof ENV_NAMES)[number], string>> = {}
const originalWarn = console.warn
let warnings: unknown[][] = []

beforeEach(() => {
  for (const name of ENV_NAMES) {
    saved[name] = process.env[name]
    delete process.env[name]
  }
  warnings = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args)
  }
  resetApiRateLimits()
})

afterEach(() => {
  console.warn = originalWarn
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  resetApiRateLimits()
})

describe('assertApiRequestAllowed (WI-189)', () => {
  it('(1) 600 writes pass, the 601st is refused with Retry-After 1-60, a GET from the same token still passes', () => {
    send(600, { tokenId: 't1', ip: '10.0.0.1', method: 'POST' })
    const err = refusal(() => assertApiRequestAllowed({ tokenId: 't1', ip: '10.0.0.1', method: 'PATCH', now: NOW + 1_000 }))
    assert.ok(err instanceof RateLimitError, 'still a RateLimitError, so every 429 path holds')
    assert.equal(err.kind, 'token-writes')
    assert.ok(err.retryAfterSeconds >= 1 && err.retryAfterSeconds <= 60, `retryAfter ${err.retryAfterSeconds}`)
    assert.equal(err.retryAfterSeconds, 59)
    assert.match(err.message, /^Too many requests for this API key\. Try again in 59 seconds\.$/)
    assertApiRequestAllowed({ tokenId: 't1', ip: '10.0.0.1', method: 'GET', now: NOW + 1_000 })
    // HEAD and OPTIONS are reads too.
    assertApiRequestAllowed({ tokenId: 't1', ip: '10.0.0.1', method: 'HEAD', now: NOW + 1_000 })
    assertApiRequestAllowed({ tokenId: 't1', ip: '10.0.0.1', method: 'options', now: NOW + 1_000 })
  })

  it('(2) 1,200 requests pass, the 1,201st GET is refused', () => {
    send(1_200, { tokenId: 't1', ip: '10.0.0.1', method: 'GET' })
    const err = refusal(() => assertApiRequestAllowed({ tokenId: 't1', ip: '10.0.0.1', method: 'GET', now: NOW }))
    assert.equal(err.kind, 'token')
    assert.equal(err.retryAfterSeconds, 60)
  })

  it('(3) a second token from the same address is unaffected until the address reaches 3,000', () => {
    send(1_200, { tokenId: 't1', ip: '10.0.0.1', method: 'GET' })
    refusal(() => assertApiRequestAllowed({ tokenId: 't1', ip: '10.0.0.1', method: 'GET', now: NOW }))
    send(1_200, { tokenId: 't2', ip: '10.0.0.1', method: 'GET' })
    send(600, { tokenId: 't3', ip: '10.0.0.1', method: 'GET' })
    // The refused request above counted nowhere: the address holds exactly 3,000.
    const err = refusal(() => assertApiRequestAllowed({ tokenId: 't3', ip: '10.0.0.1', method: 'GET', now: NOW }))
    assert.equal(err.kind, 'address')
    assert.match(err.message, /^Too many requests from this address\./)
    // Another address is untouched.
    assertApiRequestAllowed({ tokenId: 't4', ip: '10.0.0.2', method: 'GET', now: NOW })
  })

  it('(4) an unknown address is never address-limited', () => {
    for (let t = 0; t < 4; t += 1) send(1_000, { tokenId: `t${t}`, ip: 'unknown', method: 'GET' })
    assertApiRequestAllowed({ tokenId: 't9', ip: 'unknown', method: 'GET', now: NOW })
  })

  it('(5) a new window passes again', () => {
    send(600, { tokenId: 't1', ip: '10.0.0.1', method: 'POST' })
    refusal(() => assertApiRequestAllowed({ tokenId: 't1', ip: '10.0.0.1', method: 'POST', now: NOW + 59_999 }))
    assertApiRequestAllowed({ tokenId: 't1', ip: '10.0.0.1', method: 'POST', now: NOW + 60_000 })
  })

  it('(6) env overrides are read, and a bad value falls back with one warn', () => {
    process.env.API_TOKEN_REQUESTS_PER_MINUTE = '5'
    process.env.API_TOKEN_WRITES_PER_MINUTE = '2'
    process.env.API_ADDRESS_REQUESTS_PER_MINUTE = 'lots'
    assert.deepEqual(apiRateLimitBudgets(), { tokenRequests: 5, tokenWrites: 2, addressRequests: 3_000 })
    apiRateLimitBudgets()
    send(2, { tokenId: 't1', ip: '10.0.0.1', method: 'DELETE' })
    assert.equal(refusal(() => send(1, { tokenId: 't1', ip: '10.0.0.1', method: 'POST' })).kind, 'token-writes')
    send(3, { tokenId: 't1', ip: '10.0.0.1', method: 'GET' })
    assert.equal(refusal(() => send(1, { tokenId: 't1', ip: '10.0.0.1', method: 'GET' })).kind, 'token')
    const envWarnings = warnings.filter((args) => String(args[0]).includes('API_ADDRESS_REQUESTS_PER_MINUTE'))
    assert.equal(envWarnings.length, 1, 'the bad value warns once, at first use')
    for (const bad of ['0', '-3', '1.5']) {
      resetApiRateLimits()
      process.env.API_TOKEN_WRITES_PER_MINUTE = bad
      assert.equal(apiRateLimitBudgets().tokenWrites, 600, `${bad} falls back`)
    }
  })

  it('(6b) one refusal log line per window and key, carrying the token id but not the address', () => {
    process.env.API_TOKEN_REQUESTS_PER_MINUTE = '1'
    send(1, { tokenId: 't1', ip: '10.0.0.1', method: 'GET' })
    for (let i = 0; i < 5; i += 1) refusal(() => send(1, { tokenId: 't1', ip: '10.0.0.1', method: 'GET' }))
    const refused = warnings.filter((args) => args[0] === '[testlane] api rate limit refused')
    assert.equal(refused.length, 1)
    assert.deepEqual(refused[0][1], { kind: 'token', tokenId: 't1', count: 1 })
    assert.ok(!JSON.stringify(refused).includes('10.0.0.1'))
  })

  it('(7) the store never holds more than 10,000 keys after 20,000 distinct tokens', () => {
    for (let t = 0; t < 20_000; t += 1) {
      assertApiRequestAllowed({ tokenId: `tok-${t}`, ip: 'unknown', method: 'GET', now: NOW })
      assert.ok(apiRateLimitStoreSize() <= API_RATE_LIMIT_MAX_KEYS)
    }
    assert.equal(apiRateLimitStoreSize(), API_RATE_LIMIT_MAX_KEYS)
  })
})
