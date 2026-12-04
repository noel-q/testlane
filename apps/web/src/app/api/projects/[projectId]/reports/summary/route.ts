import { getReportSummary } from '@testlane/db/services/report-summary'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { reportSummaryQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET — WI-133: everything the Reports screen shows for a scope and range, counted on the server over every run in
 * scope and every case of the project (KPIs, runs, top failing, effectiveness, requirements coverage). reports.view.
 * A plan or run outside the project is 404.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = reportSummaryQuerySchema.parse({
      scopeType: searchParams.get('scopeType') ?? undefined,
      scopeId: searchParams.get('scopeId') ?? undefined,
      rangeRuns: searchParams.get('rangeRuns') ?? undefined,
    })
    const { projectName: _projectName, ...summary } = await getReportSummary(actor.id, projectId, query)
    return jsonSuccess(summary)
  } catch (err) {
    return handleRouteError(err)
  }
}
