import { setUserPassword, withSupportFor } from '@testlane/db/services/user'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { setUserPasswordBodySchema, userIdParamSchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ userId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Passwords can only be set or reset from a signed-in browser session, not with an API token.')
    const { userId } = userIdParamSchema.parse(await context.params)
    const body = setUserPasswordBodySchema.parse(await request.json().catch(() => ({})))

    const result = await setUserPassword({
      actorId: actor.id,
      userId,
      password: body.password,
    })

    // N-BUG-78: another user's support standing only for a Super Admin, as Edit user answers.
    return jsonSuccess({
      ...(await withSupportFor(actor.id, result.user)),
      temporaryPassword: result.plaintextPassword,
      mode: result.mode,
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
