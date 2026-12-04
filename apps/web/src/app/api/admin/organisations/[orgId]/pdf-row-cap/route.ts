import { z } from 'zod'
import { setOrgPdfRowCap } from '@testlane/db/services/organisation'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

const ORG_SESSION_MESSAGE = 'Organisations can only be changed from a signed-in browser session, not with an API token.'

/** Parsed here, not in `lib/api/schemas.ts`: the service checks the bounds (100 to 10,000). */
const pdfRowCapBodySchema = z.object({ pdfRowCap: z.number().int() }).strict()

type RouteContext = { params: Promise<{ orgId: string }> }

/**
 * PATCH /api/admin/organisations/:orgId/pdf-row-cap — `{ pdfRowCap }` (WI-219): the most rows one list PDF (Audit
 * Trail, Users) holds in that organisation, a whole number from 100 to 10,000. Super Admin only, any organisation;
 * audited `organisation.settings_updated`. Browser session only (403 SESSION_REQUIRED for an API token).
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, ORG_SESSION_MESSAGE)
    const { orgId } = await context.params
    const body = pdfRowCapBodySchema.parse(await request.json())
    const organisation = await setOrgPdfRowCap({ actorId: actor.id, orgId, pdfRowCap: body.pdfRowCap })
    return jsonSuccess(organisation)
  } catch (err) {
    return handleRouteError(err)
  }
}
