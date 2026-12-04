/**
 * email-change-client.ts — your own sign-in email change from My Account (WI-139). The confirm call
 * lives beside the public page that makes it (`app/confirm-email/confirm-email-client.ts`).
 */

import { testlaneFetch } from './fetch'

/** Loose shape check before sending; the server has the real rule. */
export function looksLikeEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
}

/**
 * `POST /api/users/me/email-change`. Resolves to null when the server took the request (202: a link
 * went out, or the address was taken; the answer is the same), else the message to show.
 */
export async function requestEmailChange(currentPassword: string, newEmail: string): Promise<string | null> {
  try {
    const res = await testlaneFetch('/api/users/me/email-change', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newEmail }),
    })
    if (res.ok) return null
    const payload = await res.json().catch(() => null)
    if (payload?.error?.code === 'VALIDATION_ERROR') return 'Enter a valid email address.'
    return payload?.error?.message ?? 'Could not send the link. Try again.'
  } catch {
    return "Can't reach the server. Try again."
  }
}
