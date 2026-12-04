'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { signIn } from 'next-auth/react'
import { useRouter, useSearchParams } from 'next/navigation'
import { sanitizeCallbackUrl } from '@/lib/auth/sanitize-callback-url'
import {
  getCasConfig,
  isCasBypassActive,
  rememberCasBypass,
  shouldAutoRedirectToCas,
  type CasPublicConfigClient,
} from '@/lib/auth/cas/cas-client'
import { DEMO_CONTENT } from '@/fresh/demo/demo-content'

export function LoginScreen() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [expired, setExpired] = useState(false)
  const [loading, setLoading] = useState(false)
  const [casConfig, setCasConfig] = useState<CasPublicConfigClient | null>(null)
  const [casReady, setCasReady] = useState(false)
  const [redirectingToCas, setRedirectingToCas] = useState(false)
  const resetOk = searchParams.get('reset') === '1'
  // N-WI-3: an invite was accepted but the automatic sign-in after it didn't work.
  const acceptedOk = searchParams.get('accepted') === '1'
  const ssoError = searchParams.get('sso_error') === '1'
  const bypassQuery = searchParams.get('bypass') === '1'
  const bypass = isCasBypassActive(searchParams)

  useEffect(() => {
    if (bypassQuery) rememberCasBypass()
  }, [bypassQuery])

  useEffect(() => {
    let cancelled = false
    void getCasConfig().then((cfg) => {
      if (cancelled) return
      setCasConfig(cfg)
      setCasReady(true)
      if (shouldAutoRedirectToCas(cfg, isCasBypassActive(searchParams))) {
        setRedirectingToCas(true)
        window.location.href = cfg.loginUrl!
      }
    })
    return () => {
      cancelled = true
    }
  }, [searchParams])

  useEffect(() => {
    if (ssoError) {
      setError('Single sign-on failed. Try again, or sign in with a break-glass password.')
    }
  }, [ssoError])

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setExpired(false)
    setLoading(true)

    try {
      // Probe first — NextAuth v4 loses custom authorize error codes.
      const probe = await fetch('/api/auth/login-probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      const probeBody = await probe.json().catch(() => null)
      if (probe.status === 403 && probeBody?.error?.code === 'PASSWORD_EXPIRED') {
        setExpired(true)
        setError(probeBody.error.message ?? 'Your password has expired. Reset it to continue.')
        return
      }
      if (probe.status === 403 && probeBody?.error?.code === 'SSO_ENFORCED') {
        setError(
          probeBody.error.message ??
            'This account signs in via SSO — use the SSO button below.',
        )
        return
      }
      if (!probe.ok) {
        setError(probeBody?.error?.message ?? 'Incorrect email or password.')
        return
      }

      const result = await signIn('credentials', {
        email,
        password,
        redirect: false,
      })

      if (!result || result.error) {
        setError('Incorrect email or password.')
        return
      }

      router.push(sanitizeCallbackUrl(searchParams.get('callbackUrl')))
    } catch {
      setError("Can't reach the server. Check your connection and try again.")
    } finally {
      setLoading(false)
    }
  }

  const showSsoButton = Boolean(casReady && casConfig?.enabled && casConfig.loginUrl)
  const showBreakGlassBadge = bypass && Boolean(casConfig?.enabled)

  if (redirectingToCas) {
    return (
      <div className="login-screen">
        <div className="login-right" style={{ width: '100%' }}>
          <div className="login-form-wrap">
            <h2 className="login-title">Single sign-on</h2>
            <p className="login-desc">Redirecting to single sign-on…</p>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="login-screen">
      <div className="login-left">
        <div>
          <div className="login-wordmark">Testlane</div>
          <div className="login-tagline">Test Management</div>
        </div>
        <div className="login-mid">
          <ul className="login-bullets">
            <li>
              <i className="ti ti-circle-check" aria-hidden />
              Plan, execute and trace testing in one place
            </li>
            <li>
              <i className="ti ti-circle-check" aria-hidden />
              Requirements and defects linked to every case
            </li>
            <li>
              <i className="ti ti-circle-check" aria-hidden />
              Reports your auditors will actually read
            </li>
          </ul>
          <Link href="/demo" className="login-demo-link">
            <span className="login-demo-icon" aria-hidden>
              <i className="ti ti-player-play-filled" />
            </span>
            <span className="login-demo-text">
              <span className="login-demo-title">{DEMO_CONTENT.video.src ? 'Watch the product walkthrough' : 'See what Testlane does'}</span>
              {DEMO_CONTENT.video.durationLabel ? (
                <span className="login-demo-meta">
                  {DEMO_CONTENT.video.durationLabel} · no sign-in needed
                </span>
              ) : null}
            </span>
            <i className="ti ti-arrow-right login-demo-arrow" aria-hidden />
          </Link>
        </div>
        <div className="login-copy">© 2026 Testlane</div>
      </div>
      <div className="login-right">
        <div className="login-form-wrap">
          <h2 className="login-title">Sign in</h2>
          <p className="login-desc">Use a seeded demo account to continue to Testlane.</p>
          {showBreakGlassBadge ? (
            <p className="login-badge">Break-glass password login</p>
          ) : null}
          {resetOk ? (
            <p className="login-notice">Password updated. Sign in with your new password.</p>
          ) : null}
          {acceptedOk ? (
            <p className="login-notice">Password set: sign in.</p>
          ) : null}
          {showSsoButton ? (
            <>
              <button
                type="button"
                className="btn btn-p login-sso"
                onClick={() => {
                  if (casConfig?.loginUrl) window.location.href = casConfig.loginUrl
                }}
              >
                <i className="ti ti-world" aria-hidden />
                Continue with Enterprise SSO
              </button>
              <div className="login-divider">
                <span />
                <span>or</span>
                <span />
              </div>
            </>
          ) : null}
          <form onSubmit={(e) => void handleSubmit(e)}>
            {error ? <p className="form-error" style={{ marginBottom: 12 }}>{error}</p> : null}
            {expired ? (
              <p style={{ marginBottom: 12 }}>
                <Link href={`/forgot-password${email ? `?email=${encodeURIComponent(email)}` : ''}`}>
                  Reset your password
                </Link>
              </p>
            ) : null}
            <label className="login-label" htmlFor="login-email">Email</label>
            <input
              id="login-email"
              className="inp login-inp"
              type="email"
              placeholder="you@example.com"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
            <label className="login-label" htmlFor="login-password">Password</label>
            <input
              id="login-password"
              className="inp login-inp"
              type="password"
              placeholder="••••••••"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
              <Link href="/forgot-password" style={{ fontSize: 13 }}>
                Forgot password?
              </Link>
            </div>
            <button type="submit" className="btn btn-p login-submit" disabled={loading}>
              {loading ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
          {!showSsoButton ? (
            <>
              <div className="login-divider">
                <span />
                <span>or</span>
                <span />
              </div>
              <button
                type="button"
                className="btn btn-neutral login-sso"
                title="Coming soon"
                disabled
              >
                <i className="ti ti-world" aria-hidden />
                Continue with Enterprise SSO
              </button>
            </>
          ) : null}
          <p className="login-footnote">Local demo: sign in with a seeded account (see the README).</p>
        </div>
      </div>
    </div>
  )
}
