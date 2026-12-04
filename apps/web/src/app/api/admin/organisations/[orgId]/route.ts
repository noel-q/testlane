import { updateOrganisation } from '@testlane/db/services/organisation'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { updateOrganisationBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

const ORG_SESSION_MESSAGE = 'Organisations can only be changed from a signed-in browser session, not with an API token.'

type RouteContext = { params: Promise<{ orgId: string }> }

/**
 * PATCH /api/admin/organisations/:orgId — `{ name?, isActive?, runPolicies? }` (WI-109, WI-134). Rename and
 * run policies: a Super Admin any org, an Administrator their own. Deactivate or reactivate: Super Admin
 * only. Every change is checked before any is written. Browser session only (403 SESSION_REQUIRED for an
 * API token).
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, ORG_SESSION_MESSAGE)
    const { orgId } = await context.params
    const body = updateOrganisationBodySchema.parse(await request.json())
    const organisation = await updateOrganisation({
      actorId: actor.id,
      orgId,
      name: body.name,
      isActive: body.isActive,
      runPolicies: body.runPolicies,
    })
    return jsonSuccess(organisation)
  } catch (err) {
    return handleRouteError(err)
  }
}
