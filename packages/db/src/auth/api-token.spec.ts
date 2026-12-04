/**
 * API token pure-part tests (WI-98, R9).
 * Run from packages/db: pnpm test:api-token
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  apiTokenFailureKey,
  hashApiToken,
  mintApiToken,
  readBearer,
  shouldWriteLastUsed,
} from './api-token'

const req = (headers: Record<string, string>) => ({
  headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
})

describe('mintApiToken', () => {
  it('is rly_ + 43 base64url characters, prefix = its first 12, hash = sha256 hex', () => {
    const { raw, hash, prefix } = mintApiToken()
    assert.match(raw, /^rly_[A-Za-z0-9_-]{43}$/)
    assert.equal(prefix, raw.slice(0, 12))
    assert.ok(prefix.startsWith('rly_'))
    assert.match(hash, /^[0-9a-f]{64}$/)
    assert.equal(hash, hashApiToken(raw))
    assert.notEqual(mintApiToken().raw, raw)
  })
})

describe('readBearer', () => {
  it('reads the Authorization: Bearer header, trimmed, any case', () => {
    assert.equal(readBearer(req({ authorization: 'Bearer rly_abc ' })), 'rly_abc')
    assert.equal(readBearer(req({ authorization: 'bearer rly_abc' })), 'rly_abc')
  })
  it('a Bearer scheme with no value is still a bearer attempt (never falls through to the cookie)', () => {
    assert.equal(readBearer(req({ authorization: 'Bearer' })), '')
  })
  it('ignores other schemes, query strings and cookies', () => {
    assert.equal(readBearer(req({ authorization: 'Basic dXNlcjpwYXNz' })), null)
    assert.equal(readBearer(req({ cookie: 'access_token=rly_abc' })), null)
    assert.equal(readBearer(req({})), null)
  })
})

describe('last_used_at throttle', () => {
  it('writes once, then not again within a minute, then again after it', () => {
    const writes = new Map<string, number>()
    assert.equal(shouldWriteLastUsed(writes, 't1', 1_000), true)
    assert.equal(shouldWriteLastUsed(writes, 't1', 30_000), false)
    assert.equal(shouldWriteLastUsed(writes, 't1', 60_999), false)
    assert.equal(shouldWriteLastUsed(writes, 't1', 61_000), true)
    assert.equal(shouldWriteLastUsed(writes, 't2', 30_000), true)
  })
})

describe('failure key', () => {
  it('counts per address, and not at all for an unknown address', () => {
    assert.equal(apiTokenFailureKey('203.0.113.7'), 'apikey:ip:203.0.113.7')
    assert.equal(apiTokenFailureKey('unknown'), null)
  })
})
