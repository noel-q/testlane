import { getProvisioningStatus } from '@testlane/db/provisioning'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET /api/admin/provisioning/status — global admin+ only. */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const status = await getProvisioningStatus(actor.id)
    return jsonSuccess(status)
  } catch (err) {
    return handleRouteError(err)
  }
}
