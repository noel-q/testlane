import { getReportDrillDown } from '@testlane/db/services/report-summary'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { reportDrillDownQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET — WI-133: a page of the Reports drill-down (executed results in scope, by run then case position), with the
 * filter's total. reports.view. A plan or run scope outside the project is 404; a `runId` outside the scope is an
 * empty page.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = reportDrillDownQuerySchema.parse({
      scopeType: searchParams.get('scopeType') ?? undefined,
      scopeId: searchParams.get('scopeId') ?? undefined,
      rangeRuns: searchParams.get('rangeRuns') ?? undefined,
      runId: searchParams.get('runId') ?? undefined,
      rootFolderId: searchParams.get('rootFolderId') ?? undefined,
      statuses: searchParams.get('statuses') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
      offset: searchParams.get('offset') ?? undefined,
    })
    const page = await getReportDrillDown(
      actor.id,
      projectId,
      { scopeType: query.scopeType, scopeId: query.scopeId, rangeRuns: query.rangeRuns },
      { runId: query.runId, rootFolderId: query.rootFolderId, statuses: query.statuses },
      { limit: query.limit, offset: query.offset },
    )
    return jsonSuccess(page)
  } catch (err) {
    return handleRouteError(err)
  }
}
