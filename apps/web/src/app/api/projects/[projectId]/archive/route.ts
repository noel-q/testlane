import { archiveProject } from '@testlane/db/services/project-archive'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

/**
 * POST — archive a project (WI-102): an org admin, from a browser session only. The
 * project leaves every list and every project route refuses it until it is restored.
 * 409 PROJECT_HAS_RUNNING_JOBS while a bulk job is queued or running on it.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Projects can only be archived from a signed-in browser session.')
    const { projectId } = await context.params
    return jsonSuccess(await archiveProject({ actorId: actor.id, projectId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
