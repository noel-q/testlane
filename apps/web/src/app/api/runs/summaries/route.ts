import { listProjectRunSummaries } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { listRunSummariesQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const { searchParams } = new URL(request.url)
    const query = listRunSummariesQuerySchema.parse({
      projectId: searchParams.get('projectId') ?? undefined,
      status: searchParams.get('status') ?? undefined,
      q: searchParams.get('q') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
      before: searchParams.get('before') ?? undefined,
      beforeId: searchParams.get('beforeId') ?? undefined,
      automated: searchParams.get('automated') ?? undefined,
      source: searchParams.get('source') ?? undefined,
      milestoneId: searchParams.get('milestoneId') ?? undefined,
    })
    const runs = await listProjectRunSummaries({
      actorId: actor.id,
      ...query,
    })
    return jsonSuccess({ runs })
  } catch (err) {
    return handleRouteError(err)
  }
}
