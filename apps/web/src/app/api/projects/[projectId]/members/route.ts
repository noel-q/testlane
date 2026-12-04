import { listProjectMembersForManagement } from '@testlane/db/services/project'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET — WI-126: the project's members with what the caller may change, the roles they may give
 * here and whether they are its last manager. Edit projects on the project.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const result = await listProjectMembersForManagement({
      actorId: actor.id,
      projectId,
      viaApiToken: actor.auth === 'token',
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
