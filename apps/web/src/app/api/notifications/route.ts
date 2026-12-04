import { listNotifications } from '@testlane/db/services/notification'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { listNotificationsQuerySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

/** GET /api/notifications — the caller's own notifications, newest first (F8). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const url = new URL(request.url)
    const query = listNotificationsQuerySchema.parse({
      state: url.searchParams.get('state') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      before: url.searchParams.get('before') ?? undefined,
    })
    const result = await listNotifications({
      actorId: actor.id,
      state: query.state,
      limit: query.limit,
      before: query.before,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
