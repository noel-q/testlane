import { testProvisioningPublish } from '@testlane/db/provisioning'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** POST /api/admin/provisioning/test — global admin+ only. */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const result = await testProvisioningPublish(actor.id)
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
