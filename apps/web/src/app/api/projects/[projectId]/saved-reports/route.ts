import { createSavedReport, listSavedReports } from '@testlane/db/services/saved-report'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createSavedReportBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** GET — N-WI-9: the caller's own saved reports plus every one shared with the project. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const reports = await listSavedReports({ actorId: actor.id, projectId })
    return jsonSuccess({ reports })
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST — N-WI-9: save a Reports view (private unless isShared), with an optional description (WI-212). The creator is
 * the session actor. Create similar (WI-213) posts the dialog's values here; there is no copy route.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createSavedReportBodySchema.parse(await request.json())

    const report = await createSavedReport({
      actorId: actor.id,
      projectId,
      name: body.name,
      description: body.description,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      rangeRuns: body.rangeRuns,
      compare: body.compare,
      isShared: body.isShared,
    })

    return jsonSuccess(report, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
