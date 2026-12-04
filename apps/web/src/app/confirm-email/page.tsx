'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense, useState } from 'react'
import { AuthFrame } from '@/fresh/components/AuthFrame'
import { confirmEmailChange } from './confirm-email-client'
import '@/fresh/styles/fresh.css'

const LINK_GONE_COPY = 'This link has expired or was already used. Ask for a new one on My Account.'
/** BUG-279's neutral message: never says where the address is used. */
const TAKEN_COPY = "This email can't be used. It may already belong to a Testlane account."
const NETWORK_COPY = "Couldn't reach Testlane. Try again."
const RATE_LIMITED_COPY = 'Too many attempts. Try again in a few minutes.'

/** A retry can't help: the link is spent, or the address is taken. */
function isFinal(code: string): boolean {
  return code !== 'NETWORK' && code !== 'RATE_LIMITED'
}

/** Fixed copy for a refused confirm, never a server message (the page is public). */
function messageFor(code: string): string {
  switch (code) {
    case 'EMAIL_TAKEN':
      return TAKEN_COPY
    case 'NETWORK':
      return NETWORK_COPY
    case 'RATE_LIMITED':
      return RATE_LIMITED_COPY
    case 'NON_SSO_EMAIL_WHILE_SSO_ENFORCED':
      return "While SSO is enabled, a user's email must be on one of the SSO domains. Ask your Testlane administrator."
    default:
      return LINK_GONE_COPY
  }
}

/**
 * WI-139: the page the email change link opens, signed in or not. It never confirms on load (mail
 * scanners open links): one button posts the token, then the user signs in again with the new address.
 */
function ConfirmEmailForm() {
  const searchParams = useSearchParams()
  const token = searchParams.get('token') ?? ''
  const [confirmed, setConfirmed] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(token ? null : LINK_GONE_COPY)
  const [final, setFinal] = useState(!token)
  const [loading, setLoading] = useState(false)

  async function handleConfirm() {
    setError(null)
    setLoading(true)
    try {
      const result = await confirmEmailChange(token)
      if (result.ok) setConfirmed(result.email)
      else {
        setError(messageFor(result.code))
        setFinal(isFinal(result.code))
      }
    } finally {
      setLoading(false)
    }
  }

  if (confirmed !== null) {
    return (
      <div className="login-form-wrap" data-testid="confirm-email-done">
        <h2 className="login-title">Email changed</h2>
        <p className="login-state">Your sign-in email is now {confirmed}. Sign in with it.</p>
        <Link href="/login" className="btn btn-p login-submit" style={{ textDecoration: 'none' }}>Sign in</Link>
      </div>
    )
  }

  return (
    <div className="login-form-wrap">
      <h2 className="login-title">Confirm new email</h2>
      <p className="login-desc">
        Confirm to make this your Testlane sign-in email. You&apos;ll then sign in again everywhere.
      </p>
      {error ? <p className="form-error" style={{ marginBottom: 12 }} role="alert">{error}</p> : null}
      {final ? null : (
        <button type="button" className="btn btn-p login-submit" disabled={loading} onClick={() => void handleConfirm()}>
          {loading ? 'Confirming…' : 'Confirm new email'}
        </button>
      )}
      <p className="login-footnote" style={{ marginTop: 16 }}>
        <Link href="/login">Back to sign in</Link>
      </p>
    </div>
  )
}

export default function ConfirmEmailPage() {
  return (
    <AuthFrame>
      <Suspense fallback={<div className="login-form-wrap"><p>Loading…</p></div>}>
        <ConfirmEmailForm />
      </Suspense>
    </AuthFrame>
  )
}
