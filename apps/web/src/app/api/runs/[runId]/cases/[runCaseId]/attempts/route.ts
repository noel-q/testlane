import { listRunCaseAttempts } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { listRunCaseAttemptsQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string; runCaseId: string }>
}

/**
 * WI-158b (C1): a run case's automated tries (retries and each post's tries), newest first, at most 100 a page;
 * `before` (an attempt number) pages back. `testRuns.view` on the project; 404 when the run case isn't the run's.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId, runCaseId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = listRunCaseAttemptsQuerySchema.parse({
      projectId: searchParams.get('projectId') ?? undefined,
      before: searchParams.get('before') ?? undefined,
    })
    return jsonSuccess(
      await listRunCaseAttempts({
        actorId: actor.id,
        projectId: query.projectId,
        runId,
        testRunCaseId: runCaseId,
        before: query.before,
      }),
    )
  } catch (err) {
    return handleRouteError(err)
  }
}
