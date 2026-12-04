import { setActiveOrg } from '@testlane/db/services/organisation'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { setActiveOrgBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * WI-109 — a Super Admin switches the org they work in. Browser session only (Riley, 2026-10-15):
 * an API token gets 403 SESSION_REQUIRED. 403 for anyone else; 404 ORG_NOT_FOUND for an unknown
 * org. Applies from the next request, for every session and token of theirs.
 */
export async function PUT(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'The organisation you work in can only be switched from a signed-in browser session, not with an API token.')
    const body = setActiveOrgBodySchema.parse(await request.json())
    const org = await setActiveOrg({ actorId: actor.id, orgId: body.orgId })
    return jsonSuccess({ org })
  } catch (err) {
    return handleRouteError(err)
  }
}
