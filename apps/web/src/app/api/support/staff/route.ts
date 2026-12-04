import { listStaff } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

/** GET /api/support/staff — every active support user in every org (support only; Super Admins count) (N-WI-22). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    return jsonSuccess({ staff: await listStaff({ actorId: actor.id }) })
  } catch (err) {
    return handleRouteError(err)
  }
}
