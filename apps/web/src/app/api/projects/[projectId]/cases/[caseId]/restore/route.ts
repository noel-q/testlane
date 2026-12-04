import { restoreCase } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; caseId: string }> }

/** POST /api/projects/:projectId/cases/:caseId/restore — VF-18 recycle-bin restore. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, caseId } = await context.params
    const result = await restoreCase({ actorId: actor.id, projectId, caseId })
    // WI-163: movedToNoFolder when its folder is in the folder recycle bin (deleted with it).
    return jsonSuccess({ ok: true, movedToNoFolder: result.movedToNoFolder })
  } catch (err) {
    return handleRouteError(err)
  }
}
