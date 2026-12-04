/**
 * Unit tests for My Account's password change (BUG-173): the checks made before any request, and
 * the request's success and error paths with a mocked fetch.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { submitPasswordChange, validatePasswordChange } from './useChangePassword'

function mockFetch(status: number, body: unknown, calls: Array<{ url: string; init?: RequestInit }> = []) {
  return (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
}

describe('validatePasswordChange', () => {
  it('refuses a mismatch', () => {
    assert.equal(validatePasswordChange('a-long-password-1', 'a-long-password-2'), 'New password and confirmation do not match.')
  })

  it('refuses a password under 12 characters', () => {
    assert.equal(validatePasswordChange('short-pw-11', 'short-pw-11'), 'New password must be at least 12 characters.')
  })

  it('accepts 12 matching characters', () => {
    assert.equal(validatePasswordChange('exactly-12ch', 'exactly-12ch'), null)
  })
})

describe('submitPasswordChange', () => {
  it('posts both passwords and resolves null on success', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const result = await submitPasswordChange('old-password-1', 'new-password-12', mockFetch(200, { data: { ok: true } }, calls))
    assert.equal(result, null)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/api/users/me/password')
    assert.equal(calls[0].init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { currentPassword: 'old-password-1', newPassword: 'new-password-12' })
  })

  it("returns the server's message on an error", async () => {
    const result = await submitPasswordChange('wrong', 'new-password-12', mockFetch(400, { error: { message: 'Current password is incorrect.' } }))
    assert.equal(result, 'Current password is incorrect.')
  })

  it('falls back to a generic message when the error has no message', async () => {
    assert.equal(await submitPasswordChange('a', 'new-password-12', mockFetch(500, {})), 'Could not change password.')
  })

  it('reports an unreachable server', async () => {
    const failing = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
    assert.equal(await submitPasswordChange('a', 'new-password-12', failing), "Can't reach the server. Try again.")
  })
})
