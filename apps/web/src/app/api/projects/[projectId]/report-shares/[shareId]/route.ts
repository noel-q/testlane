import { revokeReportShare } from '@testlane/db/services/report-share'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; shareId: string }>
}

/** DELETE — revoke a share link. */
export async function DELETE(_request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(_request)
    const { projectId, shareId } = await context.params
    await revokeReportShare({ actorId: actor.id, projectId, shareId })
    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
