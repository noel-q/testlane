import { bulkAssignRunCases } from '@testlane/db/services/test-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { bulkAssignRunCasesBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

/**
 * Per-case assignment on test_run_cases — distinct from run-level
 * POST /api/runs/:runId/assignees (run_assignees team).
 * Supports bulk assign and unassign (assignedTo: null).
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const body = bulkAssignRunCasesBodySchema.parse(await request.json())

    const result = await bulkAssignRunCases({
      actorId: actor.id,
      projectId: body.projectId,
      runId,
      testRunCaseIds: body.testRunCaseIds,
      assignedTo: body.assignedTo,
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
