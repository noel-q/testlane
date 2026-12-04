import { getUserHoldings } from '@testlane/db/services/user'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ userId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { userId } = await context.params
    const holdings = await getUserHoldings({ actorId: actor.id, userId })
    return jsonSuccess(holdings)
  } catch (err) {
    return handleRouteError(err)
  }
}
