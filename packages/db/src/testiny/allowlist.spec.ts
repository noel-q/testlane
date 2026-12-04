/**
 * Testiny allowlist and address checks (WI-141, D4 and D10).
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isTestinyEnabled, normaliseTestinyAddress, testinyAllowedHosts } from './allowlist'
import { TestinyError } from './errors'

const env = (extra: Record<string, string> = {}) => ({
  TESTINY_ALLOWED_HOSTS: 'testiny.example.com, Other.Example.org.',
  NODE_ENV: 'test',
  ...extra,
})

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (err) {
    if (err instanceof TestinyError) return err.code
    throw err
  }
  return undefined
}

describe('testinyAllowedHosts', () => {
  it('reads a comma-separated list, lower-case, without trailing dots or blanks', () => {
    assert.deepEqual(testinyAllowedHosts(env()), ['testiny.example.com', 'other.example.org'])
    assert.deepEqual(testinyAllowedHosts({ TESTINY_ALLOWED_HOSTS: ' , ' }), [])
  })
  it('is off when unset or empty', () => {
    assert.equal(isTestinyEnabled({}), false)
    assert.equal(isTestinyEnabled({ TESTINY_ALLOWED_HOSTS: '' }), false)
    assert.equal(isTestinyEnabled(env()), true)
  })
})

describe('normaliseTestinyAddress', () => {
  it('refuses every address when the list is empty (TESTINY_DISABLED)', () => {
    assert.equal(codeOf(() => normaliseTestinyAddress('https://testiny.example.com', {})), 'TESTINY_DISABLED')
  })

  it('reduces a pasted page URL to its origin', () => {
    assert.equal(normaliseTestinyAddress('https://testiny.example.com/DP/', env()), 'https://testiny.example.com')
    assert.equal(
      normaliseTestinyAddress(' https://TESTINY.example.com/DP/testcases?folder=3#x ', env()),
      'https://testiny.example.com',
    )
    assert.equal(normaliseTestinyAddress('https://testiny.example.com./', env()), 'https://testiny.example.com')
    assert.equal(normaliseTestinyAddress('https://testiny.example.com:443/', env()), 'https://testiny.example.com')
  })

  it('takes an address without a scheme as https', () => {
    assert.equal(normaliseTestinyAddress('other.example.org/app', env()), 'https://other.example.org')
  })

  it('refuses a host that is not listed (TESTINY_HOST_NOT_ALLOWED, naming the host)', () => {
    assert.throws(
      () => normaliseTestinyAddress('https://evil.example.net/', env()),
      (err: unknown) =>
        err instanceof TestinyError &&
        err.code === 'TESTINY_HOST_NOT_ALLOWED' &&
        err.message.includes('evil.example.net') &&
        err.message.includes('administrator'),
    )
    // Exact match only: a subdomain or a look-alike suffix is another host.
    assert.equal(codeOf(() => normaliseTestinyAddress('https://a.testiny.example.com', env())), 'TESTINY_HOST_NOT_ALLOWED')
    assert.equal(codeOf(() => normaliseTestinyAddress('https://testiny.example.com.evil.net', env())), 'TESTINY_HOST_NOT_ALLOWED')
  })

  it('refuses http:// to a host that is not localhost', () => {
    assert.equal(codeOf(() => normaliseTestinyAddress('http://testiny.example.com', env())), 'TESTINY_INVALID_ADDRESS')
    assert.equal(
      codeOf(() => normaliseTestinyAddress('http://testiny.example.com', env({ TESTINY_ALLOW_HTTP_LOCALHOST: 'true' }))),
      'TESTINY_INVALID_ADDRESS',
    )
  })

  it('refuses user names, IP literals, other ports and other schemes', () => {
    assert.equal(codeOf(() => normaliseTestinyAddress('https://me:pw@testiny.example.com', env())), 'TESTINY_INVALID_ADDRESS')
    assert.equal(codeOf(() => normaliseTestinyAddress('https://10.0.0.5', env({ TESTINY_ALLOWED_HOSTS: '10.0.0.5' }))), 'TESTINY_INVALID_ADDRESS')
    assert.equal(codeOf(() => normaliseTestinyAddress('https://[::1]/', env())), 'TESTINY_INVALID_ADDRESS')
    assert.equal(codeOf(() => normaliseTestinyAddress('https://testiny.example.com:8443', env())), 'TESTINY_INVALID_ADDRESS')
    assert.equal(codeOf(() => normaliseTestinyAddress('ftp://testiny.example.com', env())), 'TESTINY_INVALID_ADDRESS')
    assert.equal(codeOf(() => normaliseTestinyAddress('https://', env())), 'TESTINY_INVALID_ADDRESS')
  })

  it('never echoes a user name or password in its message', () => {
    try {
      normaliseTestinyAddress('https://admin:hunter2@testiny.example.com', env())
      assert.fail('expected a refusal')
    } catch (err) {
      assert.ok(err instanceof TestinyError)
      assert.ok(!err.message.includes('hunter2') && !err.message.includes('admin'))
    }
  })

  it('allows http://localhost only with TESTINY_ALLOW_HTTP_LOCALHOST=true outside production', () => {
    const local = { TESTINY_ALLOWED_HOSTS: 'localhost', NODE_ENV: 'test' }
    assert.equal(codeOf(() => normaliseTestinyAddress('http://localhost:4010', local)), 'TESTINY_INVALID_ADDRESS')
    assert.equal(
      normaliseTestinyAddress('http://localhost:4010/x', { ...local, TESTINY_ALLOW_HTTP_LOCALHOST: 'true' }),
      'http://localhost:4010',
    )
    assert.equal(
      codeOf(() =>
        normaliseTestinyAddress('http://localhost:4010', { ...local, TESTINY_ALLOW_HTTP_LOCALHOST: 'true', NODE_ENV: 'production' }),
      ),
      'TESTINY_INVALID_ADDRESS',
    )
  })
})
