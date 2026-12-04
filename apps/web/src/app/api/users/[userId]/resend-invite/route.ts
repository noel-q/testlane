import { resendInvite } from '@testlane/db/services/user'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { userIdParamSchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ userId: string }>
}

/**
 * POST /api/users/[userId]/resend-invite — send the invite again to an active
 * user who has never signed in (N-WI-2). Returns `{ inviteEmail }`:
 * `queued`, or `suppressed` when the address is on the suppression list.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { userId } = userIdParamSchema.parse(await context.params)

    const result = await resendInvite({ actorId: actor.id, userId, viaApiToken: actor.auth === 'token' })
    scheduleMailDrain()

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
