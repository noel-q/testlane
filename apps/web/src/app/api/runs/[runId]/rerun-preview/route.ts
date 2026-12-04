import { getRerunPreview } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { rerunPreviewQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

/**
 * large-project-pickers task-05: what a re-run of this run can carry. Counts of members whose case is
 * available today, by status, and of members whose case is archived or in the recycle bin (never carried).
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = rerunPreviewQuerySchema.parse({ projectId: searchParams.get('projectId') ?? undefined })
    return jsonSuccess(await getRerunPreview({ actorId: actor.id, projectId: query.projectId, runId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
