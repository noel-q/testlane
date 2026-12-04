import { getRunMembershipDetail } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { getRunDetailQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string; runCaseId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId, runCaseId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = getRunDetailQuerySchema.parse({
      projectId: searchParams.get('projectId') ?? undefined,
    })
    return jsonSuccess(await getRunMembershipDetail({
      actorId: actor.id,
      projectId: query.projectId,
      runId,
      testRunCaseId: runCaseId,
    }))
  } catch (err) {
    return handleRouteError(err)
  }
}
