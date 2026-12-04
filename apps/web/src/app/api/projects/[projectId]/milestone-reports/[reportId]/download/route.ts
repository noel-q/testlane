import { milestoneReportDownloadUrl } from '@testlane/db/services/milestone-report'
import { resolveSessionActor } from '@/lib/api/session'
import { handleMilestoneReportRouteError } from '@/lib/api/milestone-report-schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; reportId: string }>
}

/**
 * GET — PRJA-4345: download a generated report. Checks access every time and audits the download, then 302 to a
 * short-lived pre-signed GET (attachment disposition). 409 REPORT_NOT_READY before it succeeded, 410 REPORT_EXPIRED
 * after its 7 days.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, reportId } = await context.params
    const url = await milestoneReportDownloadUrl({ actorId: actor.id, projectId, reportId })
    // The URL is a bearer for its expiry: never cached, never logged.
    return new Response(null, { status: 302, headers: { Location: url, 'Cache-Control': 'private, no-store' } })
  } catch (err) {
    return handleMilestoneReportRouteError(err)
  }
}
