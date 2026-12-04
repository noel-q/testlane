import { hasProjectDelete, isProjectDeleteAllowed } from '@testlane/db/services/project-delete'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/project-delete — whether this caller may delete a project here (WI-102):
 * the environment's ALLOW_PROJECT_DELETE and Delete projects on the caller's org role
 * (WI-140), so the client hides Delete otherwise. Reads the same checks the delete route reads.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    return jsonSuccess({ allowed: isProjectDeleteAllowed() && (await hasProjectDelete(actor.id)) })
  } catch (err) {
    return handleRouteError(err)
  }
}
