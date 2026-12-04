import { countOrgAuditLog, listOrgAuditLog } from '@testlane/db/services/audit'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { auditFiltersFromQuery, parseOrgAuditLogQuery } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET /api/admin/audit — org-wide audit log (global admin+ only); `projectId` narrows it to one project (WI-26); sign-ins only with `includeSignIns=1`. */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const url = new URL(request.url)
    const query = parseOrgAuditLogQuery(url.searchParams)
    const filters = auditFiltersFromQuery(query)
    const list = listOrgAuditLog({
      actorId: actor.id,
      limit: query.limit,
      before: query.before,
      beforeId: query.beforeId,
      filters,
      projectId: query.projectId,
    })
    // WI-115: `includeTotal=1` adds the capped total; without it the response is unchanged.
    if (!query.includeTotal) return jsonSuccess({ entries: await list })
    const [entries, count] = await Promise.all([list, countOrgAuditLog({ actorId: actor.id, filters, projectId: query.projectId })])
    return jsonSuccess({ entries, total: count.total, totalCapped: count.capped })
  } catch (err) {
    return handleRouteError(err)
  }
}
