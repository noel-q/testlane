import { updateRequirement } from '@testlane/db/services/requirement'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateRequirementBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; requirementId: string }>
}

/** PATCH — update title/description/status (S2-04 / BUG-06). */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, requirementId } = await context.params
    const body = updateRequirementBodySchema.parse(await request.json())

    const updated = await updateRequirement({
      actorId: actor.id,
      projectId,
      requirementId,
      title: body.title,
      description: body.description,
      status: body.status,
    })

    return jsonSuccess(updated)
  } catch (err) {
    return handleRouteError(err)
  }
}
