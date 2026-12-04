import { listMilestoneReports, startMilestoneReport } from '@testlane/db/services/milestone-report'
import { resolveSessionActor } from '@/lib/api/session'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import {
  handleMilestoneReportRouteError,
  parseMilestoneReportConfig,
  milestoneReportListQuerySchema,
} from '@/lib/api/milestone-report-schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** GET — PRJA-4345: every milestone report in the project (any author), newest first, `?cursor=&limit=` (≤ 50). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const url = new URL(request.url)
    const query = milestoneReportListQuerySchema.parse({
      cursor: url.searchParams.get('cursor') || undefined,
      limit: url.searchParams.get('limit') || undefined,
    })
    const page = await listMilestoneReports({ actorId: actor.id, projectId, cursor: query.cursor, limit: query.limit })
    return jsonSuccess(page)
  } catch (err) {
    return handleMilestoneReportRouteError(err)
  }
}

/** POST — PRJA-4345: start generating a milestone report in the background; 202 with the queued report. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const config = parseMilestoneReportConfig(await request.json())
    const report = await startMilestoneReport({ actorId: actor.id, projectId, config })
    scheduleBulkJobDrain()
    return jsonSuccess({ report }, 202)
  } catch (err) {
    return handleMilestoneReportRouteError(err)
  }
}
