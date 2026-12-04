import {
  createScheduledRun,
  listScheduledRuns,
} from '@testlane/db/services/scheduled-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createScheduledRunBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const schedules = await listScheduledRuns(actor.id, projectId)
    return jsonSuccess({ schedules })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createScheduledRunBodySchema.parse(await request.json())

    const created = await createScheduledRun({
      actorId: actor.id,
      projectId,
      testPlanId: body.testPlanId,
      name: body.name,
      cadence: body.cadence,
      nextFireAt: body.nextFireAt,
      defaultAssignee: body.defaultAssignee,
      active: body.active,
    })

    return jsonSuccess(created, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
