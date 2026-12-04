import { setActiveFieldsForProject } from '@testlane/db/services/custom-field'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { setProjectActiveCustomFieldsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

/** POST the active custom-field ids for one project. Project admin+. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = setProjectActiveCustomFieldsBodySchema.parse(await request.json())
    const result = await setActiveFieldsForProject({
      actorId: actor.id,
      projectId,
      fieldIds: body.fieldIds,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
