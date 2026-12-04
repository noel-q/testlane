import { revokeApiKey } from '@testlane/db/services/admin-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ keyId: string }>
}

/**
 * POST /api/admin/api-keys/[keyId]/revoke — revoke an API token (WI-98): an org admin
 * who may manage its user, or its own user. Browser session only.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const { keyId } = await context.params
    const apiKey = await revokeApiKey({ actorId: actor.id, keyId })
    return jsonSuccess(apiKey)
  } catch (err) {
    return handleRouteError(err)
  }
}
