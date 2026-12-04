import { getAutomationAdminView } from '@testlane/db/services/automation-settings'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/automation — WI-158b: Admin › Automation's data for the org the actor acts in: the retention
 * setting, every source (per project) and every field the org's automated runs carry, merged with what an admin set.
 * Super Admin only (B1); everyone else 403.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    return jsonSuccess(await getAutomationAdminView(actor.id))
  } catch (err) {
    return handleRouteError(err)
  }
}
