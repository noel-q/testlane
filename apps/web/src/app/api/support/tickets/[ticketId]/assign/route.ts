import { assignTicket } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { supportAssignBodySchema } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ ticketId: string }> }

/** POST /api/support/tickets/[ticketId]/assign — support assigns (own id = pick up) or unassigns (null); a new ticket moves to open (N-WI-22). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const params = await context.params
    const body = supportAssignBodySchema.parse(await request.json())
    return jsonSuccess(await assignTicket({ actorId: actor.id, ...params, ...body }), 200)
  } catch (err) {
    return handleRouteError(err)
  }
}
