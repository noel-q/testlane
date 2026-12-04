import { countMyAuditLog, listMyAuditLog } from '@testlane/db/services/audit'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { auditFiltersFromQuery, parseMyAuditLogQuery } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** SN-19 — the caller's own audit history across accessible projects; sign-ins only with `includeSignIns=1`. */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const url = new URL(request.url)
    const query = parseMyAuditLogQuery(url.searchParams)
    const filters = auditFiltersFromQuery(query)
    const list = listMyAuditLog({
      actorId: actor.id,
      limit: query.limit,
      before: query.before,
      beforeId: query.beforeId,
      filters,
    })
    // WI-115: `includeTotal=1` adds the capped total; without it the response is unchanged.
    if (!query.includeTotal) return jsonSuccess({ entries: await list })
    const [entries, count] = await Promise.all([list, countMyAuditLog({ actorId: actor.id, filters })])
    return jsonSuccess({ entries, total: count.total, totalCapped: count.capped })
  } catch (err) {
    return handleRouteError(err)
  }
}
