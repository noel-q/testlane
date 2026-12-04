'use client'

import { Suspense, useEffect } from 'react'
import { signIn } from 'next-auth/react'
import { useRouter, useSearchParams } from 'next/navigation'
import { sanitizeCallbackUrl } from '@/lib/auth/sanitize-callback-url'
import '@/fresh/styles/fresh.css'

function CasCallbackInner() {
  const router = useRouter()
  const searchParams = useSearchParams()

  useEffect(() => {
    let cancelled = false
    async function exchange() {
      const ticket = searchParams.get('ticket')
      if (!ticket) {
        router.replace('/login?sso_error=1')
        return
      }
      try {
        const result = await signIn('cas', { ticket, redirect: false })
        if (cancelled) return
        if (!result || result.error) {
          router.replace('/login?sso_error=1')
          return
        }
        router.replace(sanitizeCallbackUrl(searchParams.get('callbackUrl')))
      } catch {
        if (!cancelled) router.replace('/login?sso_error=1')
      }
    }
    void exchange()
    return () => {
      cancelled = true
    }
  }, [router, searchParams])

  return (
    <div className="login-screen">
      <div className="login-right" style={{ width: '100%' }}>
        <div className="login-form-wrap">
          <h2 className="login-title">Single sign-on</h2>
          <p className="login-desc">Signing you in…</p>
        </div>
      </div>
    </div>
  )
}

export default function CasCallbackPage() {
  return (
    <Suspense fallback={null}>
      <CasCallbackInner />
    </Suspense>
  )
}
