import { flagProjectAsImportCreated } from '@testlane/db/services/project-import-delete'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * POST — mark a rehearsal project as import-created (WI-91), so the import delete
 * accepts it: only when its slug has "rehearsal" as a hyphen-separated word
 * (409 NOT_A_REHEARSAL_PROJECT otherwise). Import permission; idempotent.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    return jsonSuccess(await flagProjectAsImportCreated({ actorId: actor.id, projectId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
