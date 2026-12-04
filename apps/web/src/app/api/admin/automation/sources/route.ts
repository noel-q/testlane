import { updateAutomationSource } from '@testlane/db/services/automation-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateAutomationSourceBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * PATCH /api/admin/automation/sources — WI-158b: a source's display name and retention override (`inherit` follows
 * the org) in one project of the actor's org (404 otherwise). Super Admin only (B1). Audits `automation.source_updated`.
 */
export async function PATCH(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    // BUG-497: browser session only, as the other org-wide settings; a key may still read GET /api/admin/automation.
    requireCookieSession(actor, 'Automation settings can only be changed from a signed-in browser session, not with an API token.')
    const body = updateAutomationSourceBodySchema.parse(await request.json())
    return jsonSuccess({ source: await updateAutomationSource(actor.id, body) })
  } catch (err) {
    return handleRouteError(err)
  }
}
