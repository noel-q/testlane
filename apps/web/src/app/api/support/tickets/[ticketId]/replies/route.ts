import { addReply } from '@testlane/db/services/support'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'
import { jsonSuccess } from '@/lib/api/response'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { supportReplyBodySchema } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ ticketId: string }> }

/** POST /api/support/tickets/[ticketId]/replies — a public reply, or (support) an internal note; support must send `visibility` (N-WI-22). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Support tickets are available from a signed-in browser session only.')
    const params = await context.params
    const body = supportReplyBodySchema.parse(await request.json())
    const data = await addReply({ actorId: actor.id, ...params, ...body })
    // Emails it queued (or an auto-close it made) go out after the response.
    scheduleMailDrain()
    return jsonSuccess(data, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
