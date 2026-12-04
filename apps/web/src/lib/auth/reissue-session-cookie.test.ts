/**
 * Unit tests for re-issuing the caller's session cookie after their own password change (BUG-218):
 * same user, the new epoch, NextAuth's cookie name and flags, chunks expired.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { decode, encode } from 'next-auth/jwt'
import { NextRequest, NextResponse } from 'next/server'
import { reissueSessionCookie } from './reissue-session-cookie'

const SECRET = 'test-secret-for-reissue-session-cookie'
const TOKEN = { id: 'user-1', name: 'Una', orgId: 'org-1', roleDefinitionId: 'role-1', roleName: 'Editor', passwordEpoch: 4 }

/** A route handler receives a NextRequest, whose `cookies` getToken reads. */
async function requestWith(cookieName: string, extraCookies = ''): Promise<Request> {
  const value = await encode({ token: TOKEN, secret: SECRET })
  return new NextRequest('http://localhost:3001/api/users/me/password', {
    method: 'POST',
    headers: { cookie: `${cookieName}=${value}${extraCookies}` },
  })
}

function setCookieFor(response: NextResponse, name: string): string | undefined {
  return response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))
}

describe('reissueSessionCookie', () => {
  const saved = { secret: process.env.NEXTAUTH_SECRET, url: process.env.NEXTAUTH_URL }
  beforeEach(() => {
    process.env.NEXTAUTH_SECRET = SECRET
  })
  afterEach(() => {
    process.env.NEXTAUTH_SECRET = saved.secret
    process.env.NEXTAUTH_URL = saved.url
  })

  it('re-issues the same user with the new epoch, HttpOnly, SameSite=Lax, Path=/, not Secure on http', async () => {
    process.env.NEXTAUTH_URL = 'http://localhost:3001'
    const response = NextResponse.json({ data: { ok: true } })
    await reissueSessionCookie(await requestWith('next-auth.session-token'), response, { passwordEpoch: 5 })
    const header = setCookieFor(response, 'next-auth.session-token')
    assert.ok(header, 'a session Set-Cookie')
    assert.match(header, /HttpOnly/i)
    assert.match(header, /SameSite=lax/i)
    assert.match(header, /Path=\//)
    assert.doesNotMatch(header, /Secure/i)
    const value = header.split(';')[0].slice('next-auth.session-token='.length)
    const token = await decode({ token: value, secret: SECRET })
    assert.equal(token?.id, 'user-1')
    assert.equal(token?.name, 'Una')
    assert.equal(token?.passwordEpoch, 5)
  })

  it('uses the __Secure- name and Secure when NEXTAUTH_URL is https', async () => {
    process.env.NEXTAUTH_URL = 'https://testlane.example.test'
    const response = NextResponse.json({ data: { ok: true } })
    await reissueSessionCookie(await requestWith('__Secure-next-auth.session-token'), response, { passwordEpoch: 9 })
    const header = setCookieFor(response, '__Secure-next-auth.session-token')
    assert.ok(header, 'a __Secure- session Set-Cookie')
    assert.match(header, /Secure/)
    const token = await decode({ token: header.split(';')[0].split('=').slice(1).join('='), secret: SECRET })
    assert.equal(token?.passwordEpoch, 9)
  })

  it('expires chunked session cookies so they cannot shadow the new one', async () => {
    process.env.NEXTAUTH_URL = 'http://localhost:3001'
    const response = NextResponse.json({ data: { ok: true } })
    // A real chunked session: the token split across `.0` and `.1`, no unchunked cookie.
    const value = await encode({ token: TOKEN, secret: SECRET })
    const half = Math.ceil(value.length / 2)
    const request = new NextRequest('http://localhost:3001/api/users/me/password', {
      method: 'POST',
      headers: { cookie: `next-auth.session-token.0=${value.slice(0, half)}; next-auth.session-token.1=${value.slice(half)}` },
    })
    await reissueSessionCookie(request, response, { passwordEpoch: 5 })
    for (const chunk of ['next-auth.session-token.0', 'next-auth.session-token.1']) {
      assert.match(setCookieFor(response, chunk) ?? '', /Max-Age=0/i, chunk)
    }
    const header = setCookieFor(response, 'next-auth.session-token')
    const token = await decode({ token: header!.split(';')[0].slice('next-auth.session-token='.length), secret: SECRET })
    assert.equal(token?.passwordEpoch, 5)
  })

  it('sets nothing without a session token', async () => {
    process.env.NEXTAUTH_URL = 'http://localhost:3001'
    const response = NextResponse.json({ data: { ok: true } })
    await reissueSessionCookie(new NextRequest('http://localhost:3001/x', { method: 'POST' }), response, { passwordEpoch: 5 })
    assert.equal(response.headers.getSetCookie().length, 0)
  })
})
