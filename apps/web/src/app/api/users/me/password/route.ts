import { changeOwnPassword } from '@testlane/db/services/user'
import { authOptions } from '@/lib/auth/auth-options'
import { reissueSessionCookie } from '@/lib/auth/reissue-session-cookie'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { changeOwnPasswordBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

/**
 * Session-authenticated self-service password change (MAIL-2b). The success response re-issues the
 * caller's session cookie with the new password epoch, so only their other sessions end (BUG-218).
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Passwords can only be set or reset from a signed-in browser session, not with an API token.')
    const body = changeOwnPasswordBodySchema.parse(await request.json())

    const { passwordEpoch } = await changeOwnPassword({
      actorId: actor.id,
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
    })
    scheduleMailDrain()

    // BUG-218: this session keeps working with the new epoch; the user's other sessions end.
    const response = jsonSuccess({ ok: true })
    await reissueSessionCookie(request, response, { passwordEpoch }, { maxAge: authOptions.session?.maxAge })
    return response
  } catch (err) {
    return handleRouteError(err)
  }
}
