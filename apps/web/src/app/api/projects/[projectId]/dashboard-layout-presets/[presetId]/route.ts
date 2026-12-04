import { deletePreset, renamePreset } from '@testlane/db/services/dashboard-preset'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { renameDashboardPresetBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; presetId: string }> }

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, presetId } = await context.params
    const body = renameDashboardPresetBodySchema.parse(await request.json())
    const preset = await renamePreset({
      actorId: actor.id,
      projectId,
      presetId,
      name: body.name,
    })
    return jsonSuccess(preset)
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, presetId } = await context.params
    await deletePreset({ actorId: actor.id, projectId, presetId })
    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
