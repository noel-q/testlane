import { getPublicReportShare } from '@testlane/db/services/report-share'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ token: string }>
}

/**
 * GET — public report share by token (no session).
 * Middleware allowlists `/api/share/*` so this is reachable unauthenticated.
 */
export async function GET(_request: Request, context: RouteContext) {
  try {
    const { token } = await context.params
    const share = await getPublicReportShare(token)
    return jsonSuccess(share)
  } catch (err) {
    return handleRouteError(err)
  }
}
