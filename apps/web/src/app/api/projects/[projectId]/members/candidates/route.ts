import { searchProjectMemberCandidates } from '@testlane/db/services/project'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { projectMemberCandidatesQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** GET — WI-126: users of the project's org the caller could add (name and email only). Edit projects on the project. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const url = new URL(request.url)
    const query = projectMemberCandidatesQuerySchema.parse({
      q: url.searchParams.get('q') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
    })
    const users = await searchProjectMemberCandidates({ actorId: actor.id, projectId, q: query.q, limit: query.limit })
    return jsonSuccess({ users })
  } catch (err) {
    return handleRouteError(err)
  }
}
