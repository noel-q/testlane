import { listMilestoneRequirements } from '@testlane/db/services/milestone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { listMilestoneRequirementsQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; milestoneId: string }>
}

/**
 * N-WI-21 task-03: the milestone's related requirements (`testRuns.view`): one row per requirement × run case of its
 * runs (requirements with a Jira key). `?q=&result=&sort=key|status|result|run&order=&page=&pageSize=`.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    const searchParams = new URL(request.url).searchParams
    const query = listMilestoneRequirementsQuerySchema.parse({
      page: searchParams.get('page') ?? undefined,
      pageSize: searchParams.get('pageSize') ?? undefined,
      q: searchParams.get('q') ?? undefined,
      result: searchParams.get('result') ?? undefined,
      sort: searchParams.get('sort') ?? undefined,
      order: searchParams.get('order') ?? undefined,
    })
    return jsonSuccess(await listMilestoneRequirements({ actorId: actor.id, projectId, milestoneId, ...query }))
  } catch (err) {
    return handleRouteError(err)
  }
}
