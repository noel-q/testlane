import { listPickerCasesByIds } from '@testlane/db/services/case-selection'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { pickerCasesByIdsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * POST /api/projects/:projectId/cases/picker/by-ids — slim case rows by id (plan-tree-picker task-01, N-WI-8):
 * body `{ ids }` (1 to 250); answers `{ rows }` in the order given, one row per distinct id. Ids that aren't an
 * active case of this project are left out with no error. `testCases.view`, as the other picker reads.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = pickerCasesByIdsBodySchema.parse(await request.json())
    return jsonSuccess(await listPickerCasesByIds({ actorId: actor.id, projectId, ids: body.ids }))
  } catch (err) {
    return handleRouteError(err)
  }
}
