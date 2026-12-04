import { createReportShare, listReportShares } from '@testlane/db/services/report-share'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createReportShareBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** GET — list active (non-revoked) share links for the project. */
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(_request)
    const { projectId } = await context.params
    const shares = await listReportShares({ actorId: actor.id, projectId })
    return jsonSuccess({ shares })
  } catch (err) {
    return handleRouteError(err)
  }
}

/** POST — create a shareable link with a frozen report snapshot. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createReportShareBodySchema.parse(await request.json())

    const share = await createReportShare({
      actorId: actor.id,
      projectId,
      title: body.title,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      rangeRuns: body.rangeRuns,
      compare: body.compare,
      snapshot: body.snapshot,
    })

    return jsonSuccess(share, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
