import { addRunCaseComment, listRunCaseComments } from '@testlane/db/services/run-comment'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { getRunProjectId } from '@testlane/db'
import { createRunCaseCommentBodySchema } from '@/lib/api/schemas'
import { jsonCreated, jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string; runCaseId: string }>
}

/** WI-97: a run case's comments, oldest first (`testRuns.view`). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId, runCaseId } = await context.params
    const projectId = await getRunProjectId(runId)
    if (!projectId) {
      return jsonError('RUN_NOT_FOUND', `Test run not found: ${runId}`, 404)
    }
    return jsonSuccess(
      await listRunCaseComments({ actorId: actor.id, projectId, testRunId: runId, testRunCaseId: runCaseId }),
    )
  } catch (err) {
    return handleRouteError(err)
  }
}

/** WI-97: add a comment (`testRuns.execute`; 201, or 200 with the existing one on an import re-send). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId, runCaseId } = await context.params
    const body = createRunCaseCommentBodySchema.parse(await request.json())
    const projectId = await getRunProjectId(runId)
    if (!projectId) {
      return jsonError('RUN_NOT_FOUND', `Test run not found: ${runId}`, 404)
    }
    const result = await addRunCaseComment({
      actorId: actor.id,
      projectId,
      testRunId: runId,
      testRunCaseId: runCaseId,
      content: body.content,
      createdAt: body.createdAt,
      authorId: body.authorId,
      externalSource: body.externalSource,
      externalId: body.externalId,
    })
    return jsonCreated(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
