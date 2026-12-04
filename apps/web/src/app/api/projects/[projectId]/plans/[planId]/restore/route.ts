import { restorePlan } from '@testlane/db/services/test-plan'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; planId: string }> }

/** POST /api/projects/:projectId/plans/:planId/restore — VF-18 recycle-bin restore. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, planId } = await context.params
    await restorePlan({ actorId: actor.id, projectId, planId })
    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
