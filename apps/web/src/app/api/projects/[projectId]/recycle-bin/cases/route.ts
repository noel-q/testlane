import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import { listCasesInRecycleBinPage } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { caseRecycleBinPageQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** WI-21: one page of the case recycle bin, newest first, with the bin's total. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'projects', 'view')
    const { searchParams } = new URL(request.url)
    const query = caseRecycleBinPageQuerySchema.parse({
      page: searchParams.get('page') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
      q: searchParams.get('q') ?? undefined,
    })
    const result = await listCasesInRecycleBinPage(projectId, {
      offset: (query.page - 1) * query.limit,
      limit: query.limit,
      q: query.q || undefined,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
