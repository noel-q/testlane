import { countPickerFolders } from '@testlane/db/services/case-selection'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { pickerCountsQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET /api/projects/:projectId/cases/picker/counts — every folder's `direct` and `subtree` count of active
 * cases, plus `unfiled` and `total`; with `excludeRunId`, without that run's cases (large-project-pickers
 * task-01). Without a run the numbers equal `GET …/folders`'.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = pickerCountsQuerySchema.parse({ excludeRunId: searchParams.get('excludeRunId') || undefined })
    return jsonSuccess(await countPickerFolders({ actorId: actor.id, projectId, excludeRunId: query.excludeRunId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
