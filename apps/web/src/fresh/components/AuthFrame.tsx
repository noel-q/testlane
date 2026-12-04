import type { ReactNode } from 'react'

/**
 * The sign-in screen's frame (brand panel left, form right) for the public auth pages:
 * Accept invitation, Reset password and Forgot password (N-WI-3). The `login-*` classes
 * are LoginScreen's; the sign-in screen keeps its own copy for its bullets and demo link.
 */
export function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <div className="login-screen">
      <div className="login-left">
        <div>
          <div className="login-wordmark">Testlane</div>
          <div className="login-tagline">Test Management</div>
        </div>
        <div className="login-copy">© 2026 Testlane</div>
      </div>
      <div className="login-right">{children}</div>
    </div>
  )
}
