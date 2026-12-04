import { isTestinyEnabled } from '@testlane/db/testiny/connect'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** WI-141: whether this Testlane allows any Testiny host (`TESTINY_ALLOWED_HOSTS`), so the Import dialog offers it. */
export async function GET(request: Request) {
  try {
    await resolveSessionActor(request)
    return jsonSuccess({ enabled: isTestinyEnabled() })
  } catch (err) {
    return handleRouteError(err)
  }
}
