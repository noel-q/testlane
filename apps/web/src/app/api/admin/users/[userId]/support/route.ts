import { setUserSupport } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { supportSetUserSupportBodySchema } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ userId: string }> }

/**
 * PATCH /api/admin/users/[userId]/support — a Super Admin sets or clears a user's support flag (tier SDA or SE, lead),
 * for any org's user (N-WI-22). Its own route, so updateUser and PATCH /api/users/[userId] don't change. Browser
 * session only: a token can't raise access.
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'The support flag can only be set from a signed-in browser session.')
    const { userId } = await context.params
    const body = supportSetUserSupportBodySchema.parse(await request.json())
    return jsonSuccess(await setUserSupport({ actorId: actor.id, userId, ...body }))
  } catch (err) {
    return handleRouteError(err)
  }
}
