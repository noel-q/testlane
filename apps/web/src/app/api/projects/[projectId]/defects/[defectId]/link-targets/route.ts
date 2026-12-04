import { listDefectLinkTargets } from '@testlane/db/services/defect'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { defectLinkTargetsQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; defectId: string }>
}

/**
 * GET — BUG-302: what the defect's Link execution offers: failed or blocked run cases in the project's open runs
 * with no active link to this defect, newest first (`{ targets, hasMore }`; `?q=` searches the case ref or title
 * and the run ref; `?limit=` 1-100, default 50). defects.view.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, defectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = defectLinkTargetsQuerySchema.parse({
      q: searchParams.get('q') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
    })
    const result = await listDefectLinkTargets({ actorId: actor.id, projectId, defectId, q: query.q, limit: query.limit })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
