import { getMilestoneSummary } from '@testlane/db/services/milestone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; milestoneId: string }>
}

/**
 * N-WI-21 task-03: the milestone's summary card (`testRuns.view`): the milestone, run counts (manual, automated, open,
 * closed), result counts and percentages, completion rate (null with no run cases), defect and requirement counts.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    return jsonSuccess(await getMilestoneSummary({ actorId: actor.id, projectId, milestoneId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
