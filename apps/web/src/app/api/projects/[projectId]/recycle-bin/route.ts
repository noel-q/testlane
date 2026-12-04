import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import '@testlane/db/services/test-case'
import '@testlane/db/services/test-run'
import { listRecycleBin } from '@testlane/db/services/recycle-bin'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'projects', 'view')

    const items = await listRecycleBin(projectId)
    return jsonSuccess(items)
  } catch (err) {
    return handleRouteError(err)
  }
}
