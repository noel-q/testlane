import { listMyWork } from '@testlane/db/services/test-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { parseMyWorkListFilters } from './parse-filters'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

/** GET — run-level summaries of the caller's (or, with myWork.viewOthers, another member's) assigned queue (NEW-08). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { assigneeUserId, status, runId, completed, includeClosed, q } = parseMyWorkListFilters(
      new URL(request.url),
    )

    const runs = await listMyWork({
      actorId: actor.id,
      projectId,
      assigneeUserId,
      filters: { status, runId, completed, includeClosed, q },
    })
    return jsonSuccess({ runs })
  } catch (err) {
    return handleRouteError(err)
  }
}
