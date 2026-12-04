import {
  getAdminMailSettings,
  updateAdminMailSettings,
} from '@testlane/db/services/admin-mail-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateAdminMailSettingsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET /api/admin/mail-settings — org SMTP settings (global admin+ only). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const settings = await getAdminMailSettings(actor.id)
    return jsonSuccess(settings)
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * PATCH /api/admin/mail-settings — upsert org SMTP settings. Super Admin, browser session only
 * (BUG-286: the server decides where every password-reset link goes).
 */
export async function PATCH(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'The mail server settings can only be changed from a signed-in browser session, not with an API token.')
    const patch = updateAdminMailSettingsBodySchema.parse(await request.json())
    const settings = await updateAdminMailSettings({
      actorId: actor.id,
      patch,
    })
    return jsonSuccess(settings)
  } catch (err) {
    return handleRouteError(err)
  }
}
