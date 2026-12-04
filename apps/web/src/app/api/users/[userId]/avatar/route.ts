import { avatarRedirectMaxAgeSeconds, getAvatarRedirect } from '@testlane/db/services/user-avatar'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ userId: string }>
}

/**
 * WI-119: a user's profile photo, as a 302 to a short-lived pre-signed GET, cached privately for five
 * minutes (less than the pre-sign expiry). Readable by the user, a Super Admin, or anyone active in the
 * user's organisation; anyone else gets 404. 404 AVATAR_NOT_FOUND when the user has no photo. The `?v=`
 * on the URL clients get changes with each new photo. The pre-signed URL is a bearer: never logged.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { userId } = await context.params
    const { url } = await getAvatarRedirect({ actorId: actor.id, userId })
    return new Response(null, {
      status: 302,
      headers: { Location: url, 'Cache-Control': `private, max-age=${avatarRedirectMaxAgeSeconds()}` },
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
