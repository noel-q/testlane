import { listHelpPages } from '@testlane/db/services/help'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * GET /api/help/pages — N-WI-12 (Help page): the Help pages Testlane copied from BookStack, grouped order (chapter,
 * then page). `?q=` searches title and body (full text; each hit has a `snippet`), `?screen=` keeps the pages tagged
 * for a screen (a `ModuleSlug`), `?kind=` one of `guide`, `steps`, `video`. Also `lastSyncedAt`. Any signed-in user:
 * Help is platform-wide and holds no org data. Never calls BookStack.
 */
export async function GET(request: Request) {
  try {
    await resolveSessionActor(request)
    const params = new URL(request.url).searchParams
    return jsonSuccess(
      await listHelpPages({
        q: params.get('q')?.slice(0, 200) ?? undefined,
        screen: params.get('screen')?.slice(0, 40) ?? undefined,
        kind: params.get('kind') ?? undefined,
      }),
    )
  } catch (err) {
    return handleRouteError(err)
  }
}
