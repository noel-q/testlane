import { previewFolderRecycle } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; folderId: string }> }

/**
 * GET /api/projects/:projectId/folders/:folderId/recycle-preview (WI-163): the folder delete dialog's counts,
 * subtree-wide, cases already in the recycle bin left out:
 * `{ subfolderCount, caseCount, archivedCount, withResultsCount }`. Needs the delete permission.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, folderId } = await context.params
    return jsonSuccess(await previewFolderRecycle({ actorId: actor.id, projectId, folderId }))
  } catch (err) {
    return handleRouteError(err)
  }
}
