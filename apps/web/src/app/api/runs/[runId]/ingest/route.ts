import { getRunIngestState } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { getRunDetailQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

/**
 * VF-40 task-05 (D14): whether a background job is still recording results into this run (or failed doing so). The
 * Summary section's notice polls it every 5 s while the run fills; the job is the pipeline's, so the viewer's own
 * jobs list can't say.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = getRunDetailQuerySchema.parse({
      projectId: searchParams.get('projectId') ?? undefined,
    })
    return jsonSuccess({
      ingest: await getRunIngestState({ actorId: actor.id, projectId: query.projectId, runId }),
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
