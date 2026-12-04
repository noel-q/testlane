import { updateCaseResult } from '@testlane/db/services/execution'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { getRunProjectId } from '@testlane/db'
import { updateCaseResultBodySchema } from '@/lib/api/schemas'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string; runCaseId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId, runCaseId } = await context.params
    const body = updateCaseResultBodySchema.parse(await request.json())

    const projectId = await getRunProjectId(runId)
    if (!projectId) {
      return jsonError('RUN_NOT_FOUND', `Test run not found: ${runId}`, 404)
    }

    const result = await updateCaseResult({
      projectId,
      testRunId: runId,
      testRunCaseId: runCaseId,
      actorId: actor.id,
      status: body.status,
      comment: body.comment,
      executedAt: body.executedAt,
      executedBy: body.executedBy,
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
