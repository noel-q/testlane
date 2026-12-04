import { closeMilestone } from '@testlane/db/services/milestone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { closeMilestoneBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; milestoneId: string }>
}

/**
 * N-WI-21 task-02: close a milestone (`testRuns.edit`): seals its open runs and locks them until it is reopened.
 * Body `{}` (or none), or the import-only `{ closedAt, closedBy }`. 409 MILESTONE_CLOSED when already closed, 409
 * JOB_IN_PROGRESS while a job works on one of its runs.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    const raw = await request.text()
    const body = closeMilestoneBodySchema.parse(raw.trim() === '' ? {} : JSON.parse(raw))
    return jsonSuccess(
      await closeMilestone({ actorId: actor.id, projectId, milestoneId, closedAt: body.closedAt, closedBy: body.closedBy }),
    )
  } catch (err) {
    return handleRouteError(err)
  }
}
