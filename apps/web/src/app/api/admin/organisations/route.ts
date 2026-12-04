import { createOrganisation, listOrganisations } from '@testlane/db/services/organisation'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { createOrganisationBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET /api/admin/organisations — every org for a Super Admin; the caller's own for an Administrator (WI-109). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const organisations = await listOrganisations(actor.id)
    return jsonSuccess({ organisations })
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST /api/admin/organisations — create an org with its built-in roles (Super Admin only; WI-109).
 * Browser session only (403 SESSION_REQUIRED for an API token).
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Organisations can only be created from a signed-in browser session, not with an API token.')
    const body = createOrganisationBodySchema.parse(await request.json())
    const organisation = await createOrganisation({ actorId: actor.id, name: body.name, slug: body.slug })
    return jsonSuccess(organisation, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
