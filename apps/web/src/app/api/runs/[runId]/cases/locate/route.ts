import { locateRunMembership } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { locateRunMembershipQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = locateRunMembershipQuerySchema.parse({
      projectId: searchParams.get('projectId') ?? undefined,
      caseKey: searchParams.get('caseKey') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
      quickStatus: searchParams.get('quickStatus') ?? undefined,
      result: searchParams.get('result') ?? undefined,
      assignedTo: searchParams.get('assignedTo') ?? undefined,
      priority: searchParams.get('priority') ?? undefined,
      type: searchParams.get('type') ?? undefined,
      q: searchParams.get('q') ?? undefined,
    })
    return jsonSuccess(await locateRunMembership({
      actorId: actor.id,
      runId,
      ...query,
    }))
  } catch (err) {
    return handleRouteError(err)
  }
}
