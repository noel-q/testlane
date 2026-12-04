import { listAssignedFieldDefinitionsWithVersion } from '@testlane/db/services/custom-field'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** GET assigned custom-field definitions for project case surfaces. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const result = await listAssignedFieldDefinitionsWithVersion(actor.id, projectId)
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
