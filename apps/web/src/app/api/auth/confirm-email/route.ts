import { confirmOwnEmailChange } from '@testlane/db/services/email-change'
import { assertWithinRateLimit, clientIpFromRequest } from '@testlane/db/auth/rate-limit'
import { handleRouteError } from '@/lib/api/errors'
import { confirmEmailChangeBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

/**
 * WI-139: confirm an email change from the link mailed to the new address. No session needed: the
 * token is the proof. Every session of the account ends, so the user signs in again with the new
 * address. A POST from the page's button, never a GET, so a mail scanner opening the link changes nothing.
 */
export async function POST(request: Request) {
  try {
    const body = confirmEmailChangeBodySchema.parse(await request.json())
    const ip = clientIpFromRequest(request)
    assertWithinRateLimit(`confirmemail:${ip}:${body.token.slice(0, 16)}`)

    const result = await confirmOwnEmailChange({ rawToken: body.token })
    scheduleMailDrain()

    return jsonSuccess({ email: result.email })
  } catch (err) {
    return handleRouteError(err)
  }
}
