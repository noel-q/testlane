import { deleteSavedReport, updateSavedReport } from '@testlane/db/services/saved-report'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateSavedReportBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; reportId: string }> }

/**
 * PATCH — N-WI-9, WI-212: change any of name, description, scope (scopeType with scopeId), range, Compare and Share
 * with project (creator or admin; another user's private report is 404).
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, reportId } = await context.params
    const body = updateSavedReportBodySchema.parse(await request.json())

    const updated = await updateSavedReport({
      actorId: actor.id,
      projectId,
      reportId,
      name: body.name,
      description: body.description,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      rangeRuns: body.rangeRuns,
      compare: body.compare,
      isShared: body.isShared,
    })

    return jsonSuccess(updated)
  } catch (err) {
    return handleRouteError(err)
  }
}

/** DELETE — N-WI-9: delete a saved report (creator or admin). */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, reportId } = await context.params

    await deleteSavedReport({ actorId: actor.id, projectId, reportId })

    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
