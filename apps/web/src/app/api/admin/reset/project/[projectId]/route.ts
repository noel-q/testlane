import { resetProjectData } from '@testlane/db/services/workspace-reset'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { workspaceResetBodySchema } from '@/lib/api/schemas'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * POST /api/admin/reset/project/:projectId — clear one project's test content.
 * The project, memberships, custom-field assignments, users, and global admin
 * configuration are preserved. Global admin+ and explicit environment opt-in.
 * BUG-169: an active project only, browser session only, and the body's
 * `confirmedCounts` must equal a fresh count.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const { projectId } = await context.params
    const body = workspaceResetBodySchema.parse(await request.json())
    await resetProjectData(actor.id, projectId, body.confirmedCounts)
    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
