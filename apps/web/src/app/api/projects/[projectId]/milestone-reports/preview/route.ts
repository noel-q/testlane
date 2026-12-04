import { previewMilestoneReport } from '@testlane/db/services/milestone-report'
import { resolveSessionActor } from '@/lib/api/session'
import { jsonSuccess } from '@/lib/api/response'
import { handleMilestoneReportRouteError, parseMilestoneReportConfig } from '@/lib/api/milestone-report-schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * POST — PRJA-4345: the report's outline for a config: the milestone, its summary, the chosen runs with their counts,
 * the totals after the filter, the sections in print order, the first 10 results as printed, and whether the format's
 * cap is passed. Reads only.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const config = parseMilestoneReportConfig(await request.json())
    return jsonSuccess(await previewMilestoneReport({ actorId: actor.id, projectId, config }))
  } catch (err) {
    return handleMilestoneReportRouteError(err)
  }
}
