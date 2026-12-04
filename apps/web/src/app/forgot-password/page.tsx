'use client'

import Link from 'next/link'
import { useState } from 'react'
import { AuthFrame } from '@/fresh/components/AuthFrame'
import '@/fresh/styles/fresh.css'

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [loading, setLoading] = useState(false)

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setLoading(true)
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      const payload = await res.json().catch(() => null)
      if (!res.ok) {
        // A public page: fixed copy, never the server's message (N-WI-3).
        setError(
          payload?.error?.code === 'RATE_LIMITED'
            ? 'Too many attempts. Try again in a few minutes.'
            : payload?.error?.code === 'VALIDATION_ERROR'
              ? 'Enter a valid email address.'
              : 'Could not send reset email.',
        )
        return
      }
      setDone(true)
    } catch {
      setError("Can't reach the server. Try again.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthFrame>
      <div className="login-form-wrap">
        <h2 className="login-title">Forgot password</h2>
        <p className="login-desc">
          Enter your email and we will send a reset link if an account exists.
        </p>
        {done ? (
          <p className="login-state">
            If that email is registered, a reset link has been sent. Check your inbox.
          </p>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)}>
            {error ? <p className="form-error" style={{ marginBottom: 12 }}>{error}</p> : null}
            <label className="login-label" htmlFor="forgot-email">Email</label>
            <input
              id="forgot-email"
              className="inp login-inp"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
            <button type="submit" className="btn btn-p login-submit" disabled={loading}>
              {loading ? 'Sending…' : 'Send reset link'}
            </button>
          </form>
        )}
        <p className="login-footnote" style={{ marginTop: 16 }}>
          <Link href="/login">Back to sign in</Link>
        </p>
      </div>
    </AuthFrame>
  )
}
