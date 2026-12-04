import { resetTestData } from '@testlane/db/services/workspace-reset'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { workspaceResetBodySchema } from '@/lib/api/schemas'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * POST /api/admin/reset/test-data — clear test content from every active
 * project of the admin's organisation while preserving projects, users, roles,
 * custom fields, admin configuration and the Audit Trail. Global admin+ and
 * explicit environment opt-in. BUG-169: browser session only, and the body's
 * `confirmedCounts` must equal a fresh count.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const body = workspaceResetBodySchema.parse(await request.json())
    await resetTestData(actor.id, body.confirmedCounts)
    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
