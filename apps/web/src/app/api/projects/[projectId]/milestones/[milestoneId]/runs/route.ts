import { setMilestoneRuns } from '@testlane/db/services/milestone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { setMilestoneRunsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; milestoneId: string }>
}

/**
 * N-WI-21 task-02: add runs to, or remove them from, an open milestone (`testRuns.edit`), all or nothing:
 * `{ add?, remove? }`, at most 500 ids. Answers `{ added, removed, unchanged, milestone }`.
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    const body = setMilestoneRunsBodySchema.parse(await request.json())
    return jsonSuccess(await setMilestoneRuns({ actorId: actor.id, projectId, milestoneId, add: body.add, remove: body.remove }))
  } catch (err) {
    return handleRouteError(err)
  }
}
