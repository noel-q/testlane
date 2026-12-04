import { getRequirementCoverage } from '@testlane/db/services/requirement'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; requirementId: string }>
}

/** GET — the requirement's linked-case count and results, counted on the server (N-BUG-18). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, requirementId } = await context.params

    const coverage = await getRequirementCoverage({
      actorId: actor.id,
      projectId,
      requirementIds: [requirementId],
    })

    return jsonSuccess(coverage.get(requirementId))
  } catch (err) {
    return handleRouteError(err)
  }
}
