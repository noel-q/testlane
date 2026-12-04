'use client'

import Link from 'next/link'
import { signIn } from 'next-auth/react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useRef, useState } from 'react'
import { AuthFrame } from '@/fresh/components/AuthFrame'
import { sanitizeCallbackUrl } from '@/lib/auth/sanitize-callback-url'
import { consumeAuthLink, fetchInviteDetails, type InviteDetails } from './auth-token-client'
import '@/fresh/styles/fresh.css'

const MIN_PASSWORD = 12
/** users.name is varchar(255), as every other name schema (N-WI-3 task-03). */
const MAX_NAME = 255
const RATE_LIMITED_COPY = 'Too many attempts. Try again in a few minutes.'
const NETWORK_COPY = "Can't reach the server. Try again."

/** A link that can't be used: the page shows fixed copy and no form. Never a server message. */
type LinkState = 'expired' | 'used' | 'invalid' | 'org_inactive' | 'rate_limited' | 'network'

function linkStateFor(code: string): LinkState | null {
  switch (code) {
    case 'TOKEN_EXPIRED':
      return 'expired'
    case 'TOKEN_USED':
      return 'used'
    case 'INVALID_TOKEN':
    case 'VALIDATION_ERROR':
    case 'USER_NOT_FOUND':
    case 'BREAK_GLASS_PROTECTED':
      return 'invalid'
    case 'ORG_INACTIVE':
      return 'org_inactive'
    default:
      return null
  }
}

/** First name is everything before the first space; no space puts the whole name in First. */
function splitName(name: string): { first: string; last: string } {
  const trimmed = name.trim()
  const at = trimmed.indexOf(' ')
  return at === -1 ? { first: trimmed, last: '' } : { first: trimmed.slice(0, at), last: trimmed.slice(at + 1).trim() }
}

/** Trimmed, with every run of whitespace as one space: the server's rule for "the name changed". */
function comparableName(name: string): string {
  return name.trim().replace(/\s+/g, ' ')
}

function formatExpiry(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' })
}

/** The sign-in screen's flow (LoginScreen): the login probe, then NextAuth credentials. */
async function signInAfterAccept(email: string, password: string): Promise<boolean> {
  try {
    const probe = await fetch('/api/auth/login-probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
    if (!probe.ok) return false
    const result = await signIn('credentials', { email, password, redirect: false })
    return Boolean(result && !result.error)
  } catch {
    return false
  }
}

function LinkStateMessage({ state, isInvite }: { state: LinkState; isInvite: boolean }) {
  switch (state) {
    case 'expired':
      return isInvite ? (
        <p className="login-state">This invitation has expired. Ask your administrator to send it again.</p>
      ) : (
        <p className="login-state">
          This link has expired. <Link href="/forgot-password">Request a new reset link</Link>.
        </p>
      )
    case 'used':
      return (
        <>
          <p className="login-state">
            {isInvite ? 'This invitation has already been used.' : 'This link has already been used.'}
          </p>
          <Link href="/login" className="btn btn-p login-submit" style={{ textDecoration: 'none' }}>Sign in</Link>
        </>
      )
    case 'org_inactive':
      return <p className="login-state">This organisation isn&apos;t active in Testlane. Ask your administrator.</p>
    case 'rate_limited':
      return <p className="login-state">{RATE_LIMITED_COPY}</p>
    case 'network':
      return <p className="login-state">{NETWORK_COPY}</p>
    case 'invalid':
    default:
      return <p className="login-state">This link isn&apos;t valid.</p>
  }
}

function InviteDetailsCard({ details }: { details: InviteDetails }) {
  const projects =
    details.projectAccess === 'all'
      ? 'All projects'
      : details.projectAccess.length > 0
        ? details.projectAccess.join(', ')
        : 'No projects yet'
  return (
    <div className="login-details" data-testid="invite-details">
      <dl>
        <div className="login-details-row">
          <dt>Organisation</dt>
          <dd>{details.orgName}</dd>
        </div>
        <div className="login-details-row">
          <dt>Email</dt>
          <dd>{details.email}</dd>
        </div>
        <div className="login-details-row">
          <dt>Role</dt>
          <dd>{details.roleName}</dd>
        </div>
        <div className="login-details-row">
          <dt>Projects</dt>
          <dd>{projects}</dd>
        </div>
      </dl>
      <p className="login-details-foot">
        {details.invitedBy ? <>Invited by {details.invitedBy}. </> : null}
        This invitation expires on {formatExpiry(details.expiresAt)}.
      </p>
    </div>
  )
}

function ResetPasswordForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const token = searchParams.get('token') ?? ''
  const isInvite = searchParams.get('purpose') === 'invite'

  const [details, setDetails] = useState<InviteDetails | null>(null)
  const [linkState, setLinkState] = useState<LinkState | null>(token ? null : 'invalid')
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const lookedUp = useRef(false)

  useEffect(() => {
    // Once per page load: every lookup counts against the rate limit.
    if (!isInvite || !token || lookedUp.current) return
    lookedUp.current = true
    void fetchInviteDetails(token).then((result) => {
      if (result.ok) {
        setDetails(result.data)
        const { first, last } = splitName(result.data.name)
        setFirstName(first)
        setLastName(last)
        return
      }
      if (result.code === 'RATE_LIMITED') setLinkState('rate_limited')
      else if (result.code === 'NETWORK') setLinkState('network')
      else setLinkState(linkStateFor(result.code) ?? 'invalid')
    })
  }, [isInvite, token])

  const passwordLongEnough = newPassword.length >= MIN_PASSWORD
  const confirmMatches = confirmPassword.length > 0 && confirmPassword === newPassword
  const fullName = `${firstName.trim()} ${lastName.trim()}`.trim()

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    if (isInvite && fullName.length === 0) {
      setError('Enter your name.')
      return
    }
    if (isInvite && fullName.length > MAX_NAME) {
      setError(`Your name can be at most ${MAX_NAME} characters.`)
      return
    }
    if (!passwordLongEnough) {
      setError(`Password must be at least ${MIN_PASSWORD} characters.`)
      return
    }
    if (newPassword !== confirmPassword) {
      setError('Password and confirmation do not match.')
      return
    }
    setLoading(true)
    try {
      const nameChanged = isInvite && details !== null && comparableName(fullName) !== comparableName(details.name)
      const result = await consumeAuthLink({
        token,
        newPassword,
        ...(nameChanged ? { name: fullName } : {}),
      })
      if (!result.ok) {
        const state = linkStateFor(result.code)
        if (state) setLinkState(state)
        else if (result.code === 'RATE_LIMITED') setError(RATE_LIMITED_COPY)
        else if (result.code === 'NETWORK') setError(NETWORK_COPY)
        else if (result.code === 'INVALID_PASSWORD') setError(`Password must be at least ${MIN_PASSWORD} characters.`)
        else setError("Couldn't set your password. Try again.")
        return
      }
      if (!isInvite || !details) {
        router.push('/login?reset=1')
        return
      }
      if (await signInAfterAccept(details.email, newPassword)) {
        router.push(sanitizeCallbackUrl(null))
      } else {
        router.push('/login?accepted=1')
      }
    } finally {
      setLoading(false)
    }
  }

  const title = isInvite ? 'Accept invitation' : 'Set a new password'

  if (linkState) {
    return (
      <div className="login-form-wrap" data-testid="link-state" data-state={linkState}>
        <h2 className="login-title">{title}</h2>
        <LinkStateMessage state={linkState} isInvite={isInvite} />
        {linkState === 'used' ? null : (
          <p className="login-footnote" style={{ marginTop: 16 }}>
            <Link href="/login">Back to sign in</Link>
          </p>
        )}
      </div>
    )
  }

  if (isInvite && !details) {
    return (
      <div className="login-form-wrap">
        <h2 className="login-title">{title}</h2>
        <p className="login-desc">Loading your invitation…</p>
      </div>
    )
  }

  return (
    <div className="login-form-wrap">
      <h2 className="login-title">{title}</h2>
      <p className="login-desc">
        {isInvite
          ? 'Check your details, choose a password, and you’re in.'
          : 'Choose a new password for your account.'}
      </p>
      {details ? <InviteDetailsCard details={details} /> : null}
      <form onSubmit={(e) => void handleSubmit(e)} noValidate>
        {error ? <p className="form-error" style={{ marginBottom: 12 }} role="alert">{error}</p> : null}
        {isInvite ? (
          <div className="login-name-row">
            <div>
              <label className="login-label" htmlFor="invite-first-name">First name</label>
              <input
                id="invite-first-name"
                className="inp login-inp"
                type="text"
                autoComplete="given-name"
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                maxLength={MAX_NAME}
              />
            </div>
            <div>
              <label className="login-label" htmlFor="invite-last-name">Last name</label>
              <input
                id="invite-last-name"
                className="inp login-inp"
                type="text"
                autoComplete="family-name"
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
                maxLength={MAX_NAME}
              />
            </div>
          </div>
        ) : null}
        <label className="login-label" htmlFor="reset-password">{isInvite ? 'Password' : 'New password'}</label>
        <input
          id="reset-password"
          className="inp login-inp"
          type="password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          required
          minLength={MIN_PASSWORD}
          aria-describedby="reset-password-rule"
        />
        <p
          id="reset-password-rule"
          className={`login-rule${newPassword.length === 0 ? '' : passwordLongEnough ? ' ok' : ' bad'}`}
        >
          <i className={`ti ${passwordLongEnough ? 'ti-circle-check' : 'ti-info-circle'}`} aria-hidden />
          At least {MIN_PASSWORD} characters
        </p>
        <label className="login-label" htmlFor="reset-confirm">Confirm password</label>
        <input
          id="reset-confirm"
          className="inp login-inp"
          type="password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          required
          minLength={MIN_PASSWORD}
          aria-describedby="reset-confirm-rule"
        />
        <p
          id="reset-confirm-rule"
          className={`login-rule${confirmPassword.length === 0 ? '' : confirmMatches ? ' ok' : ' bad'}`}
        >
          <i className={`ti ${confirmMatches ? 'ti-circle-check' : 'ti-info-circle'}`} aria-hidden />
          {confirmPassword.length === 0 ? 'Type the password again' : confirmMatches ? 'Matches the password' : 'Doesn’t match the password yet'}
        </p>
        <button type="submit" className="btn btn-p login-submit" disabled={loading}>
          {loading ? 'Saving…' : isInvite ? 'Accept and sign in' : 'Update password'}
        </button>
      </form>
      <p className="login-footnote" style={{ marginTop: 16 }}>
        <Link href="/login">Back to sign in</Link>
      </p>
    </div>
  )
}

export default function ResetPasswordPage() {
  return (
    <AuthFrame>
      <Suspense fallback={<div className="login-form-wrap"><p>Loading…</p></div>}>
        <ResetPasswordForm />
      </Suspense>
    </AuthFrame>
  )
}
