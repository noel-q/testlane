import { createTicket, listTickets } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { supportCreateTicketBodySchema, supportListTicketsQuerySchema } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

/**
 * GET /api/support/tickets — tickets in the caller's view (N-WI-22). `scope` mine (default, reported by me), org (org
 * Administrators: the effective org's), all (support); `queue` (support only) implies all. `counts` per queue for
 * support. Browser session only.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const query = supportListTicketsQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams))
    const data = await listTickets({ actorId: actor.id, ...query })
    // Emails it queued (or an auto-close it made) go out after the response.
    scheduleMailDrain()
    return jsonSuccess(data)
  } catch (err) {
    return handleRouteError(err)
  }
}

/** POST /api/support/tickets — report an issue (N-WI-22). Any active user; the ticket belongs to their org. */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const body = supportCreateTicketBodySchema.parse(await request.json())
    const data = await createTicket({ actorId: actor.id, ...body })
    // Emails it queued (or an auto-close it made) go out after the response.
    scheduleMailDrain()
    return jsonSuccess(data, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
