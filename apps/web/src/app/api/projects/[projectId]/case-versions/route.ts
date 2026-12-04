import { listCaseVersionsForProject } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** All case versions for a project (FreshProvider sync). */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params

    const versions = await listCaseVersionsForProject(actor.id, projectId)

    return jsonSuccess({ versions })
  } catch (err) {
    return handleRouteError(err)
  }
}
