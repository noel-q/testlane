import { listBulkJobs } from '@testlane/db/services/bulk-job'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { listAdminBulkJobsQuerySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

/** GET /api/admin/bulk-jobs — every background job in the organisation (org admin+, F12). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const url = new URL(request.url)
    const query = listAdminBulkJobsQuerySchema.parse({
      projectId: url.searchParams.get('projectId') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
      jobType: url.searchParams.get('jobType') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      before: url.searchParams.get('before') ?? undefined,
      includeTotal: url.searchParams.get('includeTotal') ?? undefined,
    })
    const result = await listBulkJobs({
      scope: 'org',
      actorId: actor.id,
      projectId: query.projectId,
      status: query.status,
      jobType: query.jobType,
      state: query.state,
      limit: query.limit ?? 50,
      before: query.before,
      includeTotal: query.includeTotal,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
