import { previewPlanQueryDefinition } from '@testlane/db/services/test-plan'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { resolvePlanQueriesBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** Preview: resolve a query definition without writing test_plan_cases. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = resolvePlanQueriesBodySchema.parse(await request.json())

    const resolution = await previewPlanQueryDefinition(actor.id, projectId, body.queryDefinition)

    return jsonSuccess(resolution)
  } catch (err) {
    return handleRouteError(err)
  }
}
