import { updateOwnName } from '@testlane/db/services/user'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateOwnProfileBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * WI-117: change your own display name, from a signed-in browser session (any role). A script
 * renames people with an admin token through PATCH /api/users/[userId].
 */
export async function PATCH(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Your display name can only be changed from a signed-in browser session, not with an API token.')
    const body = updateOwnProfileBodySchema.parse(await request.json())
    return jsonSuccess(await updateOwnName({ actorId: actor.id, name: body.name }))
  } catch (err) {
    return handleRouteError(err)
  }
}
