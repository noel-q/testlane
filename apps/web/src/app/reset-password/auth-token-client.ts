/**
 * Client calls for the invite and reset page (N-WI-3). Results carry the
 * server's error code only: the page is public and shows fixed copy, never a
 * server message. The token is sent in the body and never logged.
 */

export interface InviteDetails {
  email: string
  name: string
  orgName: string
  roleName: string
  projectAccess: 'all' | string[]
  invitedBy: string | null
  /** ISO timestamp. */
  expiresAt: string
}

/** A server error code (`TOKEN_EXPIRED`, `RATE_LIMITED`, …), or `NETWORK` when the server can't be reached. */
export type TokenResult<T> = { ok: true; data: T } | { ok: false; code: string }

async function postJson<T>(url: string, body: unknown): Promise<TokenResult<T>> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok) {
      const code = typeof payload?.error?.code === 'string' ? payload.error.code : 'UNKNOWN'
      return { ok: false, code }
    }
    return { ok: true, data: (payload?.data ?? payload) as T }
  } catch {
    return { ok: false, code: 'NETWORK' }
  }
}

export function fetchInviteDetails(token: string): Promise<TokenResult<InviteDetails>> {
  return postJson<InviteDetails>('/api/auth/invite-details', { token })
}

export function consumeAuthLink(input: {
  token: string
  newPassword: string
  name?: string
}): Promise<TokenResult<{ ok: true; purpose: 'invite' | 'password_reset' }>> {
  return postJson('/api/auth/reset-password', input)
}
