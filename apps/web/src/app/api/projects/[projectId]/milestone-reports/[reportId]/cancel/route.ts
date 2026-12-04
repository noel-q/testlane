import { cancelMilestoneReport } from '@testlane/db/services/milestone-report'
import { resolveSessionActor } from '@/lib/api/session'
import { jsonSuccess } from '@/lib/api/response'
import { handleMilestoneReportRouteError } from '@/lib/api/milestone-report-schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; reportId: string }>
}

/**
 * POST — PRJA-4345: stop a generating report. Queued: cancelled at once. Running: the job stops before its next page
 * and leaves no file. The author or an Administrator; 409 REPORT_NOT_RUNNING once it has finished.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, reportId } = await context.params
    const report = await cancelMilestoneReport({ actorId: actor.id, projectId, reportId })
    return jsonSuccess({ report })
  } catch (err) {
    return handleMilestoneReportRouteError(err)
  }
}
