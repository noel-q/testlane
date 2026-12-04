import { listAutomationSources } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * WI-158b (P17): the distinct sources of the project's automated runs (not in the Recycle Bin), with how many runs
 * each has, for the run browser's Source filter. `testRuns.view` on the project.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    return jsonSuccess(await listAutomationSources({ actorId: actor.id, projectId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
