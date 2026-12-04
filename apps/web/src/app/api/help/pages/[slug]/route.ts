import { getHelpPage, HelpServiceError } from '@testlane/db/services/help'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ slug: string }> }

/**
 * GET /api/help/pages/[slug] — N-WI-12 (Help page): one Help page: its reduced markdown body (images as
 * `help-asset:<id>`, links to other Help pages as `help-page:<slug>`), its videos with their captions, and when it
 * synced. Any signed-in user; 404 HELP_PAGE_NOT_FOUND for an unknown slug. Never calls BookStack.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    await resolveSessionActor(request)
    const { slug } = await context.params
    return jsonSuccess(await getHelpPage(slug))
  } catch (err) {
    if (err instanceof HelpServiceError) return jsonError(err.code, err.message, err.status)
    return handleRouteError(err)
  }
}
