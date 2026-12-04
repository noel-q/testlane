import { restoreProject } from '@testlane/db/services/project-archive'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

/** POST — restore an archived project (WI-102): an org admin, from a browser session only. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Projects can only be restored from a signed-in browser session.')
    const { projectId } = await context.params
    return jsonSuccess(await restoreProject({ actorId: actor.id, projectId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
