import { reassignUserHoldings, type ReassignmentResult } from '@testlane/db/services/user'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { reassignUserBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ userId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { userId } = await context.params
    const body = reassignUserBodySchema.parse(await request.json())

    const result: ReassignmentResult = await reassignUserHoldings({
      actorId: actor.id,
      fromUserId: userId,
      toUserId: body.toUserId,
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
