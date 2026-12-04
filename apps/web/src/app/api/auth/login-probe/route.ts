import { verifyCredentials } from '@testlane/db/auth/verify-credentials'
import {
  assertSigninAllowed,
  clearSigninFailures,
  clientIpFromRequest,
  recordSigninFailure,
} from '@testlane/db/auth/rate-limit'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess, jsonError } from '@/lib/api/response'
import { z } from 'zod'

export const dynamic = 'force-dynamic'

const loginProbeBodySchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(255),
})

/**
 * Pre-signIn probe so the login UI can distinguish password expiry from
 * bad credentials. NextAuth v4 collapses authorize() throws to
 * CredentialsSignin, which loses MAIL-2c's distinct error.
 * Uses audit:false — the subsequent signIn authorize path writes the audit.
 */
export async function POST(request: Request) {
  try {
    const body = loginProbeBodySchema.parse(await request.json())
    const ip = clientIpFromRequest(request)
    // BUG-184: failed attempts only, on the same keys as NextAuth authorize.
    assertSigninAllowed(body.email, ip)

    const result = await verifyCredentials(body.email, body.password, { audit: false })
    if (!result.ok) {
      if (result.reason === 'invalid') recordSigninFailure(body.email, ip)
      if (result.reason === 'password_expired') {
        return jsonError(
          'PASSWORD_EXPIRED',
          'Your password has expired. Reset it to continue.',
          403,
        )
      }
      if (result.reason === 'sso_enforced') {
        return jsonError(
          'SSO_ENFORCED',
          'This account signs in via SSO — use the SSO button below.',
          403,
        )
      }
      return jsonError('INVALID_CREDENTIALS', 'Incorrect email or password.', 401)
    }

    clearSigninFailures(body.email)
    return jsonSuccess({
      ok: true,
      passwordExpiresInDays: result.passwordExpiresInDays,
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
