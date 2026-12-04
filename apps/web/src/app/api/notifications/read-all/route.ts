import { markAllNotificationsRead } from '@testlane/db/services/notification'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

/** POST /api/notifications/read-all — mark every unread notification of the caller's read (F8). */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const updated = await markAllNotificationsRead(actor.id)
    return jsonSuccess({ updated })
  } catch (err) {
    return handleRouteError(err)
  }
}
