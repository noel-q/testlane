import { getDashboardResultsOverTime } from '@testlane/db/services/dashboard'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { dashboardResultsOverTimeQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET — WI-133: the Dashboard's Results over time for a window, counted on the server from the open runs'
 * result events (`{ points: [{ at, passed, failed, blocked, skipped }] }`, cumulative). dashboard.view.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = dashboardResultsOverTimeQuerySchema.parse({
      start: searchParams.get('start') ?? undefined,
      end: searchParams.get('end') ?? undefined,
      buckets: searchParams.get('buckets') ?? undefined,
    })
    const result = await getDashboardResultsOverTime(actor.id, projectId, {
      start: new Date(query.start),
      end: new Date(query.end),
      buckets: query.buckets,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
