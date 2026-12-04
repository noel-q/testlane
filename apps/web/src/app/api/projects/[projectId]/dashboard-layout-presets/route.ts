import { createPreset, listPresets } from '@testlane/db/services/dashboard-preset'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createDashboardPresetBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const presets = await listPresets({ actorId: actor.id, projectId })
    return jsonSuccess({ presets })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createDashboardPresetBodySchema.parse(await request.json())
    const preset = await createPreset({
      actorId: actor.id,
      projectId,
      name: body.name,
      order: body.order,
      hidden: body.hidden,
      grid: body.grid,
    })
    return jsonSuccess(preset, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
