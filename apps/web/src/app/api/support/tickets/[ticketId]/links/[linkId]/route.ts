import { removeLink } from '@testlane/db/services/support'
import { NextResponse } from 'next/server'
import { handleRouteError } from '@/lib/api/errors'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ ticketId: string; linkId: string }> }

/** DELETE /api/support/tickets/[ticketId]/links/[linkId] — support removes a link (N-WI-22). 204. */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const { ticketId, linkId } = await context.params
    await removeLink({ actorId: actor.id, ticketId, linkId })
    return new NextResponse(null, { status: 204 })
  } catch (err) {
    return handleRouteError(err)
  }
}
