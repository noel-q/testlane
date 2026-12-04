'use client'

import { useEffect, useState } from 'react'
import type { RealApiKeyStatus } from '@/lib/testlane/admin-api-key-client'
import { AdminModal } from './admin-ui'

/** Status labels and badge classes for API keys, shared by Admin → API Keys and My Account (WI-98, WI-110). */
export const API_KEY_STATUS_LABEL: Record<RealApiKeyStatus, string> = { active: 'Active', expired: 'Expired', revoked: 'Revoked' }
/** The user-status classes: green Active, amber Expired, grey Revoked. */
export const API_KEY_STATUS_CLASS: Record<RealApiKeyStatus, string> = {
  active: 'admin-status-active',
  expired: 'admin-status-pending',
  revoked: 'admin-status-disabled',
}

export function formatApiKeyDay(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

/**
 * The newly created API key, shown once (WI-98), on Admin → API Keys and My Account (WI-110), so the
 * wording and Copy can't drift between them. Open while `token` is set; the parent drops the token
 * from its state on close, so it is kept nowhere else.
 */
export function ApiKeyRevealDialog({
  token,
  actsAs,
  expiresAt,
  accessLine,
  onClose,
}: {
  token: string | null
  /** Who the key acts as, for the footnote: a user's name, or "you". */
  actsAs: string
  expiresAt: string | null
  /** WI-188: "Access: <label>; projects: <all | keys>", under the token. */
  accessLine?: string
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    setCopied(false)
  }, [token])

  return (
    <AdminModal
      open={!!token}
      title="API key created"
      onClose={onClose}
      footer={<button type="button" className="btn btn-p" onClick={onClose}>Done</button>}
    >
      <p style={{ fontSize: 12.5, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 10 }}>
        <strong>You won&apos;t see this again.</strong> Copy the key now and store it somewhere safe. If it is lost, revoke it and create a new one.
      </p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <code style={{ flex: 1, padding: '8px 10px', background: 'var(--surface2)', borderRadius: 5, wordBreak: 'break-all' }}>
          {token}
        </code>
        <button
          type="button"
          className="btn"
          onClick={() => {
            if (!token) return
            void navigator.clipboard.writeText(token).then(() => setCopied(true))
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {accessLine ? <p style={{ fontSize: 12, color: 'var(--text)', marginTop: 10, marginBottom: 0 }}>{accessLine}</p> : null}
      <p style={{ fontSize: 12, color: 'var(--text2)', marginTop: 10 }}>
        Send it as <code>Authorization: Bearer rly_…</code>. Acts as {actsAs} · {expiresAt ? `expires ${formatApiKeyDay(expiresAt)}` : 'no expiry'}.
      </p>
    </AdminModal>
  )
}
