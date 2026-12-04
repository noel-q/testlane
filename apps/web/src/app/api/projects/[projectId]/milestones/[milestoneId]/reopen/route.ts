import { reopenMilestone } from '@testlane/db/services/milestone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; milestoneId: string }>
}

/**
 * N-WI-21 task-02: reopen a closed milestone (`testRuns.edit`, then the project's "Allow re-opening milestones" policy:
 * 403 MILESTONE_REOPEN_FORBIDDEN). Unlocks its runs; they stay closed. 409 MILESTONE_NOT_CLOSED when it isn't closed.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    return jsonSuccess(await reopenMilestone({ actorId: actor.id, projectId, milestoneId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
