import { recycleRun } from '@testlane/db/services/test-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { recycleRunBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

/**
 * POST /api/runs/:runId/recycle — move a run to the Recycle Bin from any
 * status (status archived + recycledAt). Distinct from PATCH status archived
 * (permanent archive, sealed-only).
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const body = recycleRunBodySchema.parse(await request.json())

    const result = await recycleRun({
      actorId: actor.id,
      projectId: body.projectId,
      runId,
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
