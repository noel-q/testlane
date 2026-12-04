import { updateDefect } from '@testlane/db/services/defect'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateDefectBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; defectId: string }>
}

/** PATCH — update title/description/status/severity (S2-04 / BUG-06, DFCT-05). */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, defectId } = await context.params
    const body = updateDefectBodySchema.parse(await request.json())

    const updated = await updateDefect({
      actorId: actor.id,
      projectId,
      defectId,
      title: body.title,
      description: body.description,
      status: body.status,
      severity: body.severity,
      externalKey: body.externalKey,
      externalUrl: body.externalUrl,
    })

    return jsonSuccess(updated)
  } catch (err) {
    return handleRouteError(err)
  }
}
