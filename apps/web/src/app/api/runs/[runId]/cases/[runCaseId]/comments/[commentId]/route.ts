import { deleteRunCaseComment } from '@testlane/db/services/run-comment'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { getRunProjectId } from '@testlane/db'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string; runCaseId: string; commentId: string }>
}

/** WI-97: soft-delete a run case's comment (its author, or `testRuns.edit`). */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId, runCaseId, commentId } = await context.params
    const projectId = await getRunProjectId(runId)
    if (!projectId) {
      return jsonError('RUN_NOT_FOUND', `Test run not found: ${runId}`, 404)
    }
    return jsonSuccess(
      await deleteRunCaseComment({ actorId: actor.id, projectId, testRunId: runId, testRunCaseId: runCaseId, commentId }),
    )
  } catch (err) {
    return handleRouteError(err)
  }
}
