import { getMilestoneReport } from '@testlane/db/services/milestone-report'
import { resolveSessionActor } from '@/lib/api/session'
import { jsonSuccess } from '@/lib/api/response'
import { handleMilestoneReportRouteError } from '@/lib/api/milestone-report-schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; reportId: string }>
}

/** GET — PRJA-4345: one milestone report's state and progress (the UI polls it every 2 s while it generates). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, reportId } = await context.params
    const report = await getMilestoneReport({ actorId: actor.id, projectId, reportId })
    return jsonSuccess({ report })
  } catch (err) {
    return handleMilestoneReportRouteError(err)
  }
}
