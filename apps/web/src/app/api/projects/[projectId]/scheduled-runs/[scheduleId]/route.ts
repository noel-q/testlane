import {
  deleteScheduledRun,
  updateScheduledRun,
} from '@testlane/db/services/scheduled-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateScheduledRunBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; scheduleId: string }>
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, scheduleId } = await context.params
    const body = updateScheduledRunBodySchema.parse(await request.json())

    const updated = await updateScheduledRun({
      actorId: actor.id,
      projectId,
      scheduleId,
      patch: body,
    })

    return jsonSuccess(updated)
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, scheduleId } = await context.params

    await deleteScheduledRun({ actorId: actor.id, projectId, scheduleId })

    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
