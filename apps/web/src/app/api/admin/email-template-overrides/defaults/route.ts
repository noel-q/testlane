import { getEmailTemplateDefaultsCatalog } from '@testlane/db/services/email-template-overrides'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET /api/admin/email-template-overrides/defaults — default copy + variables (global admin+). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const defaults = await getEmailTemplateDefaultsCatalog(actor.id)
    return jsonSuccess(defaults)
  } catch (err) {
    return handleRouteError(err)
  }
}
