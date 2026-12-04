import { previewWorkspaceReset } from '@testlane/db/services/workspace-reset'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { workspaceResetPreviewQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/reset/preview?scope=full|test-data|project&projectId=… — what that reset would delete, counted on the
 * server (BUG-169). Same gates and refusals as the reset itself; browser session only.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const { searchParams } = new URL(request.url)
    const query = workspaceResetPreviewQuerySchema.parse({
      scope: searchParams.get('scope') ?? undefined,
      projectId: searchParams.get('projectId') ?? undefined,
    })
    const counts = await previewWorkspaceReset(
      actor.id,
      query.scope === 'project' ? { projectId: query.projectId } : query.scope,
    )
    return jsonSuccess({ counts })
  } catch (err) {
    return handleRouteError(err)
  }
}
