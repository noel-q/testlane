import { listMilestoneDefects } from '@testlane/db/services/milestone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { listMilestoneDefectsQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; milestoneId: string }>
}

/**
 * N-WI-21 task-03: the milestone's related defects (`testRuns.view`): one row per active defect link on its run cases,
 * newest first, `?page=&pageSize=` (1-200, 50). Answers `{ items, total, page, pageSize }`.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    const searchParams = new URL(request.url).searchParams
    const query = listMilestoneDefectsQuerySchema.parse({
      page: searchParams.get('page') ?? undefined,
      pageSize: searchParams.get('pageSize') ?? undefined,
    })
    return jsonSuccess(await listMilestoneDefects({ actorId: actor.id, projectId, milestoneId, ...query }))
  } catch (err) {
    return handleRouteError(err)
  }
}
