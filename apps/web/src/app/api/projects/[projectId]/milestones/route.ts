import { createMilestone, listMilestones } from '@testlane/db/services/milestone'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createMilestoneBodySchema, listMilestonesQuerySchema, parseExternalRefQuery } from '@/lib/api/schemas'
import { jsonCreated, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * WI-100, N-WI-21: the project's milestones (`testRuns.view`), unpaged, with project-wide `counts`. Query: `status`
 * (open | closed), `q` (title or ref), `sort` and `order`; no `sort` lists dated ones first by due date.
 * `?externalSource=&externalId=` finds one.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const searchParams = new URL(request.url).searchParams
    const externalRef = parseExternalRefQuery(searchParams)
    const query = listMilestonesQuerySchema.parse({
      status: searchParams.get('status') ?? undefined,
      q: searchParams.get('q') ?? undefined,
      sort: searchParams.get('sort') ?? undefined,
      order: searchParams.get('order') ?? undefined,
    })
    return jsonSuccess(await listMilestones({ actorId: actor.id, projectId, externalRef, ...query }))
  } catch (err) {
    return handleRouteError(err)
  }
}

/** WI-100: create a milestone (`testRuns.create`; 201, or 200 with the existing one on an import re-send). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createMilestoneBodySchema.parse(await request.json())
    return jsonCreated(
      await createMilestone({
        actorId: actor.id,
        projectId,
        title: body.title,
        description: body.description,
        startAt: body.startAt,
        dueAt: body.dueAt,
        dueDate: body.dueDate,
        createdAt: body.createdAt,
        createdBy: body.createdBy,
        externalSource: body.externalSource,
        externalId: body.externalId,
      }),
    )
  } catch (err) {
    return handleRouteError(err)
  }
}
