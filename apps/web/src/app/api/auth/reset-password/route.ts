import { consumeAuthToken } from '@testlane/db/services/auth-token'
import { assertWithinRateLimit, clientIpFromRequest } from '@testlane/db/auth/rate-limit'
import { handleRouteError } from '@/lib/api/errors'
import { resetPasswordBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

/**
 * Unified invite-acceptance + password-reset consumption.
 * Purpose is taken from the stored token row, not the request body.
 */
export async function POST(request: Request) {
  try {
    const body = resetPasswordBodySchema.parse(await request.json())
    const ip = clientIpFromRequest(request)
    assertWithinRateLimit(`consume:${ip}:${body.token.slice(0, 16)}`)

    const result = await consumeAuthToken({
      rawToken: body.token,
      newPassword: body.newPassword,
      name: body.name,
    })
    scheduleMailDrain()

    return jsonSuccess({ ok: true, purpose: result.purpose })
  } catch (err) {
    return handleRouteError(err)
  }
}
