import { getTicket, updateTriage } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { supportTriageBodySchema } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ ticketId: string }> }

/** GET /api/support/tickets/[ticketId] — one ticket (ULID or SUP-<n>) in the caller's view, else 404 (N-WI-22). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const { ticketId } = await context.params
    const data = await getTicket({ actorId: actor.id, ticketId })
    // Emails it queued (or an auto-close it made) go out after the response.
    scheduleMailDrain()
    return jsonSuccess(data)
  } catch (err) {
    return handleRouteError(err)
  }
}

/** PATCH /api/support/tickets/[ticketId] — support triage: impact, priority (null = back to the matrix), category, subcategory, tier, tags. */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const { ticketId } = await context.params
    const patch = supportTriageBodySchema.parse(await request.json())
    return jsonSuccess(await updateTriage({ actorId: actor.id, ticketId, patch }))
  } catch (err) {
    return handleRouteError(err)
  }
}
