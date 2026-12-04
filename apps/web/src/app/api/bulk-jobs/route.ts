import { listBulkJobs } from '@testlane/db/services/bulk-job'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { listMyBulkJobsQuerySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

/** GET /api/bulk-jobs — the caller's own recent background jobs, light columns only (F8). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const url = new URL(request.url)
    const query = listMyBulkJobsQuerySchema.parse({
      state: url.searchParams.get('state') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      before: url.searchParams.get('before') ?? undefined,
    })
    const result = await listBulkJobs({
      scope: 'mine',
      actorId: actor.id,
      state: query.state,
      limit: query.limit,
      before: query.before,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
