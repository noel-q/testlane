import { markNotificationRead } from '@testlane/db/services/notification'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ notificationId: string }>
}

/** POST /api/notifications/[notificationId]/read — mark one of the caller's notifications read (F8). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { notificationId } = await context.params
    await markNotificationRead(actor.id, notificationId)
    return jsonSuccess({ id: notificationId })
  } catch (err) {
    return handleRouteError(err)
  }
}
