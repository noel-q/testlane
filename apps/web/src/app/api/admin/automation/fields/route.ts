import { updateAutomationField } from '@testlane/db/services/automation-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateAutomationFieldBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * PATCH /api/admin/automation/fields — WI-158b: an automation field's display name for the org (null or empty clears
 * it). Super Admin only (B1). Audits `automation.field_updated`.
 */
export async function PATCH(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    // BUG-497: browser session only, as the other org-wide settings; a key may still read GET /api/admin/automation.
    requireCookieSession(actor, 'Automation settings can only be changed from a signed-in browser session, not with an API token.')
    const body = updateAutomationFieldBodySchema.parse(await request.json())
    return jsonSuccess({ field: await updateAutomationField(actor.id, body) })
  } catch (err) {
    return handleRouteError(err)
  }
}
