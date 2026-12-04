import { updateAutomationSettings } from '@testlane/db/services/automation-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateAutomationSettingsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * PATCH /api/admin/automation/settings — WI-158b (B4): the org's retention period for automated runs (`off`, `7`,
 * `30`, `90`, `365`). Super Admin only (B1). Audits `automation.retention_updated`.
 */
export async function PATCH(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    // BUG-497: browser session only, as the other org-wide settings; a key may still read GET /api/admin/automation.
    requireCookieSession(actor, 'Automation settings can only be changed from a signed-in browser session, not with an API token.')
    const body = updateAutomationSettingsBodySchema.parse(await request.json())
    return jsonSuccess({ settings: await updateAutomationSettings(actor.id, body) })
  } catch (err) {
    return handleRouteError(err)
  }
}
