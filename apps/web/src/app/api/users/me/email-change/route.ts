import { requestOwnEmailChange } from '@testlane/db/services/email-change'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { requestEmailChangeBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

/**
 * WI-139: ask to change your own sign-in email. Mails a one-time link to the new address; nothing
 * changes until it is confirmed (`POST /api/auth/confirm-email`). The same 202 whether or not the
 * address already has a Testlane account, so the answer never says which.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Sign-in emails can only be changed from a signed-in browser session, not with an API token.')
    const body = requestEmailChangeBodySchema.parse(await request.json())

    await requestOwnEmailChange({
      actorId: actor.id,
      currentPassword: body.currentPassword,
      newEmail: body.newEmail,
    })
    scheduleMailDrain()

    return jsonSuccess({ ok: true }, 202)
  } catch (err) {
    return handleRouteError(err)
  }
}
