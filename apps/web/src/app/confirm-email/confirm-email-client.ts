/**
 * The confirm page's one call (WI-139). The result carries the server's error code only: the page is
 * public and shows fixed copy. The token is sent in the body and never logged.
 */

export type ConfirmEmailResult = { ok: true; email: string } | { ok: false; code: string }

export async function confirmEmailChange(token: string): Promise<ConfirmEmailResult> {
  try {
    const res = await fetch('/api/auth/confirm-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok) {
      return { ok: false, code: typeof payload?.error?.code === 'string' ? payload.error.code : 'UNKNOWN' }
    }
    return { ok: true, email: String(payload?.data?.email ?? '') }
  } catch {
    return { ok: false, code: 'NETWORK' }
  }
}
