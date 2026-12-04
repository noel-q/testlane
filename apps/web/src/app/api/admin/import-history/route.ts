import { countImportReports, listImportReports } from '@testlane/db/services/import-report'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { listAuditLogQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET /api/admin/import-history — org-wide import reports (global admin+ only). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const url = new URL(request.url)
    const query = listAuditLogQuerySchema.parse({
      limit: url.searchParams.get('limit') ?? undefined,
      before: url.searchParams.get('before') ?? undefined,
      beforeId: url.searchParams.get('beforeId') ?? undefined,
      includeTotal: url.searchParams.get('includeTotal') ?? undefined,
    })
    const list = listImportReports({
      actorId: actor.id,
      limit: query.limit,
      before: query.before,
      beforeId: query.beforeId,
    })
    // WI-122: `includeTotal=1` adds the capped total; without it the response is unchanged.
    if (!query.includeTotal) return jsonSuccess({ reports: await list })
    const [reports, count] = await Promise.all([list, countImportReports({ actorId: actor.id })])
    return jsonSuccess({ reports, total: count.total, totalCapped: count.capped })
  } catch (err) {
    return handleRouteError(err)
  }
}
