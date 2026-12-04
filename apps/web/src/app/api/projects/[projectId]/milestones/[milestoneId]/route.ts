import { deleteMilestone, getMilestone, updateMilestone } from '@testlane/db/services/milestone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateMilestoneBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; milestoneId: string }>
}

/** N-WI-21: one milestone (`testRuns.view`), the same object as its list row; 404 when it isn't in the project. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    return jsonSuccess(await getMilestone({ actorId: actor.id, projectId, milestoneId }))
  } catch (err) {
    return handleRouteError(err)
  }
}

/** WI-100, N-WI-21: patch a milestone's title, description, start or due date-time (`testRuns.edit`). */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    const patch = updateMilestoneBodySchema.parse(await request.json())
    return jsonSuccess(await updateMilestone({ actorId: actor.id, projectId, milestoneId, patch }))
  } catch (err) {
    return handleRouteError(err)
  }
}

/** WI-100: delete a milestone (`testRuns.edit`); its runs keep going unlinked. */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, milestoneId } = await context.params
    return jsonSuccess(await deleteMilestone({ actorId: actor.id, projectId, milestoneId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
