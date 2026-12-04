import { countAuditLog, listAuditLog } from '@testlane/db/services/audit'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { auditFiltersFromQuery, parseAuditLogQuery } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = parseAuditLogQuery(searchParams)

    const filters = auditFiltersFromQuery(query)
    const list = listAuditLog({
      actorId: actor.id,
      projectId,
      limit: query.limit,
      before: query.before,
      beforeId: query.beforeId,
      filters,
    })
    // WI-115: `includeTotal=1` adds the capped total; without it the response is unchanged.
    if (!query.includeTotal) return jsonSuccess({ entries: await list })
    const [entries, count] = await Promise.all([list, countAuditLog({ actorId: actor.id, projectId, filters })])
    return jsonSuccess({ entries, total: count.total, totalCapped: count.capped })
  } catch (err) {
    return handleRouteError(err)
  }
}
