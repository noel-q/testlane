import { createOwnApiKey, listOwnApiKeys } from '@testlane/db/services/admin-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createOwnApiKeyBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * GET /api/me/api-keys — every API token that acts as the caller, newest first, including any an
 * admin made for them (WI-110). No permission needed. Browser session only: a token can't list tokens.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const apiKeys = await listOwnApiKeys(actor.id)
    return jsonSuccess({ apiKeys })
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST /api/me/api-keys — mint an API token that acts as the caller (WI-110). Needs Create own API
 * keys on the org role; at most 10 active. The body has no user id. The raw `token` is in this
 * response only. Browser session only: a token can't mint another token.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const body = createOwnApiKeyBodySchema.parse(await request.json())

    const apiKey = await createOwnApiKey({
      actorId: actor.id,
      name: body.name,
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      access: body.access,
      projectIds: body.projectIds,
    })

    return jsonSuccess(apiKey, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
