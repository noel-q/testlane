import { listPickerCases } from '@testlane/db/services/case-selection'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { pickerCasesQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET /api/projects/:projectId/cases/picker — one page for a case picker (large-project-pickers task-01):
 * a folder's direct cases (`folderId`, or `__unfiled__`), or a search (`q`, optionally within `folderId`'s
 * subtree), optionally without a run's cases (`excludeRunId`). Slim rows; `{ rows, total, hasMore }`.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = pickerCasesQuerySchema.parse({
      folderId: searchParams.get('folderId') || undefined,
      q: searchParams.get('q') || undefined,
      excludeRunId: searchParams.get('excludeRunId') || undefined,
      limit: searchParams.get('limit') || undefined,
      offset: searchParams.get('offset') || undefined,
    })
    return jsonSuccess(await listPickerCases({ actorId: actor.id, projectId, ...query }))
  } catch (err) {
    return handleRouteError(err)
  }
}
