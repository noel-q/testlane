import { getInviteDetails } from '@testlane/db/services/auth-token'
import { assertWithinRateLimit, clientIpFromRequest, INVITE_DETAILS_LIMIT } from '@testlane/db/auth/rate-limit'
import { handleRouteError } from '@/lib/api/errors'
import { inviteDetailsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * N-WI-3: what an invite link was sent for (email, organisation, role, project
 * access, inviter, expiry), for the Accept invitation page. No session; the
 * token is read, never consumed. Only invite tokens answer.
 * BUG-278: 30 lookups per address and token per 15 minutes (each page load looks up once).
 */
export async function POST(request: Request) {
  try {
    const body = inviteDetailsBodySchema.parse(await request.json())
    const ip = clientIpFromRequest(request)
    assertWithinRateLimit(`invite-details:${ip}:${body.token.slice(0, 16)}`, INVITE_DETAILS_LIMIT)

    const details = await getInviteDetails(body.token)
    return jsonSuccess({ ...details, expiresAt: details.expiresAt.toISOString() })
  } catch (err) {
    return handleRouteError(err)
  }
}
