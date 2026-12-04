import { createApiKey, listApiKeys } from '@testlane/db/services/admin-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createApiKeyBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET /api/admin/api-keys — the org's API tokens (org admins; browser session only). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const apiKeys = await listApiKeys(actor.id)
    return jsonSuccess({ apiKeys })
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST /api/admin/api-keys — mint an API token acting as `userId` (WI-98). The raw
 * `token` is in this response only; it is never shown again. Browser session only:
 * a token can't mint another token.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const body = createApiKeyBodySchema.parse(await request.json())

    const apiKey = await createApiKey({
      actorId: actor.id,
      name: body.name,
      userId: body.userId,
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      access: body.access,
      projectIds: body.projectIds,
    })

    return jsonSuccess(apiKey, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
