import { addLink } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { supportAddLinkBodySchema } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ ticketId: string }> }

/** POST /api/support/tickets/[ticketId]/links — support links a Testlane record, a Jira issue (key only, no Jira call) or another ticket (N-WI-22). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const params = await context.params
    const body = supportAddLinkBodySchema.parse(await request.json())
    return jsonSuccess(await addLink({ actorId: actor.id, ...params, ...body }), 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
