import { approveRca } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ ticketId: string; eventId: string }> }

/** POST /api/support/tickets/[ticketId]/rca/[eventId]/approve — a support lead publishes a pending RCA draft (N-WI-22). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const params = await context.params
    const data = await approveRca({ actorId: actor.id, ...params })
    // Emails it queued (or an auto-close it made) go out after the response.
    scheduleMailDrain()
    return jsonSuccess(data, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
