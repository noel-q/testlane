import { listMySignIns } from '@testlane/db/services/audit'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** WI-118: the caller's own last 10 sign-ins (when, how, IP address, user agent), for My Account. */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    return jsonSuccess({ signIns: await listMySignIns(actor.id) })
  } catch (err) {
    return handleRouteError(err)
  }
}
