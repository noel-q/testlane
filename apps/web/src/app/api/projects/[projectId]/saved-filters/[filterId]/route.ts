import { deleteSavedFilter, renameSavedFilter } from '@testlane/db/services/saved-filter'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { renameSavedFilterBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; filterId: string }> }

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, filterId } = await context.params
    const body = renameSavedFilterBodySchema.parse(await request.json())

    const updated = await renameSavedFilter({
      actorId: actor.id,
      projectId,
      filterId,
      name: body.name,
    })

    return jsonSuccess(updated)
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, filterId } = await context.params

    await deleteSavedFilter({ actorId: actor.id, projectId, filterId })

    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
