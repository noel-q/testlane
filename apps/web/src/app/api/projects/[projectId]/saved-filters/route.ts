import { createSavedFilter, listSavedFilters } from '@testlane/db/services/saved-filter'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createSavedFilterBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { z } from 'zod'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string }> }

const listQuerySchema = z.object({
  viewContext: z.enum(['cases', 'runs', 'plans', 'audit']).optional(),
})

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = listQuerySchema.parse({
      viewContext: searchParams.get('viewContext') ?? undefined,
    })

    const filters = await listSavedFilters({
      actorId: actor.id,
      projectId,
      viewContext: query.viewContext,
    })

    return jsonSuccess({ filters })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createSavedFilterBodySchema.parse(await request.json())

    const created = await createSavedFilter({
      actorId: actor.id,
      projectId,
      viewContext: body.viewContext,
      name: body.name,
      filterState: body.filterState,
    })

    return jsonSuccess(created, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
