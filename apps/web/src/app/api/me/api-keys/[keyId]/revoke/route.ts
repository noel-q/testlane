import { revokeOwnApiKey } from '@testlane/db/services/admin-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ keyId: string }>
}

/**
 * POST /api/me/api-keys/[keyId]/revoke — revoke an API token that acts as the caller (WI-110). Any
 * other key is 404 API_KEY_NOT_FOUND; admins revoke other users' keys on Admin → API Keys. Browser
 * session only.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const { keyId } = await context.params
    const apiKey = await revokeOwnApiKey({ actorId: actor.id, keyId })
    return jsonSuccess(apiKey)
  } catch (err) {
    return handleRouteError(err)
  }
}
