import { requestPasswordReset } from '@testlane/db/services/auth-token'
import { assertWithinRateLimit, clientIpFromRequest } from '@testlane/db/auth/rate-limit'
import { handleRouteError } from '@/lib/api/errors'
import { forgotPasswordBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

/** Unauthenticated password-reset request. Always returns the same success body. */
export async function POST(request: Request) {
  try {
    const body = forgotPasswordBodySchema.parse(await request.json())
    const ip = clientIpFromRequest(request)
    assertWithinRateLimit(`forgot:${ip}:${body.email.trim().toLowerCase()}`)

    await requestPasswordReset({ email: body.email })
    scheduleMailDrain()
    return jsonSuccess({
      ok: true,
      message: 'If that email is registered, a reset link has been sent.',
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
