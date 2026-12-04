import { encode, getToken } from 'next-auth/jwt'
import type { NextResponse } from 'next/server'

/** NextAuth's default session lifetime when `authOptions.session.maxAge` is unset (30 days). */
const DEFAULT_SESSION_MAX_AGE = 30 * 24 * 60 * 60

/**
 * BUG-218: after a self-service password change, give the caller's own session the new
 * `passwordEpoch`, so only their other sessions end. Server side only: it re-encodes this request's
 * own token, never one built from scratch or an epoch from the client, and never touches the `jwt`
 * callback (re-reading the epoch there would let a signed-out session revive itself).
 *
 * Mirrors NextAuth's default session cookie (`next-auth` 4.24, `core/lib/cookie.js`): `authOptions`
 * sets no `cookies`, so `getToken` in the middleware and `session.ts` finds it under the same name.
 */
export async function reissueSessionCookie(
  request: Request,
  response: NextResponse,
  patch: { passwordEpoch: number },
  options: { maxAge?: number } = {},
): Promise<void> {
  const secret = process.env.NEXTAUTH_SECRET
  const secure = process.env.NEXTAUTH_URL?.startsWith('https://') ?? false
  const name = `${secure ? '__Secure-' : ''}next-auth.session-token`
  const token = await getToken({ req: request as never, secret, secureCookie: secure })
  if (!token || !secret) return

  // `encode` sets these afresh.
  const { iat: _iat, exp: _exp, jti: _jti, ...claims } = token
  const maxAge = options.maxAge ?? DEFAULT_SESSION_MAX_AGE
  const value = await encode({ token: { ...claims, passwordEpoch: patch.passwordEpoch }, secret, maxAge })
  const cookieOptions = { httpOnly: true, sameSite: 'lax' as const, path: '/', secure }

  // A chunked cookie (`name.0`, `name.1`) would shadow the new one; expire any chunks.
  for (const chunk of cookieNames(request).filter((n) => n.startsWith(`${name}.`))) {
    response.cookies.set(chunk, '', { ...cookieOptions, maxAge: 0 })
  }
  response.cookies.set(name, value, { ...cookieOptions, maxAge })
}

function cookieNames(request: Request): string[] {
  return (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.split('=')[0]?.trim() ?? '')
    .filter(Boolean)
}
