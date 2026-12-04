import { reopenTicket } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { supportReopenBodySchema } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ ticketId: string }> }

/** POST /api/support/tickets/[ticketId]/reopen — the reporter or support reopens a resolved ticket, optionally with a public reply (N-WI-22). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const params = await context.params
    // The body is optional: an empty request reopens without a reply.
    const text = await request.text()
    const body = supportReopenBodySchema.parse(text.trim() ? JSON.parse(text) : {})
    const data = await reopenTicket({ actorId: actor.id, ...params, ...body })
    // Emails it queued (or an auto-close it made) go out after the response.
    scheduleMailDrain()
    return jsonSuccess(data, 200)
  } catch (err) {
    return handleRouteError(err)
  }
}
