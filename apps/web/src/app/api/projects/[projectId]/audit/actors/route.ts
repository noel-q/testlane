import { listAuditActors } from '@testlane/db/services/audit'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** GET /api/projects/:projectId/audit/actors — distinct actors in the project's Audit Trail (NEW-12). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const actors = await listAuditActors({ actorId: actor.id, projectId })
    return jsonSuccess({ actors })
  } catch (err) {
    return handleRouteError(err)
  }
}
