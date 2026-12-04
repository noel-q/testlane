import { listOrgAuditActors } from '@testlane/db/services/audit'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET /api/admin/audit/actors — distinct actors in the org's Audit Trail (WI-26; global admin+ only). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const actors = await listOrgAuditActors({ actorId: actor.id })
    return jsonSuccess({ actors })
  } catch (err) {
    return handleRouteError(err)
  }
}
