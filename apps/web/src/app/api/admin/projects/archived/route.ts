import { listArchivedProjects } from '@testlane/db/services/project-archive'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** GET — the effective org's archived projects, with when and by whom (WI-102); org admins only. */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Archived projects can only be listed from a signed-in browser session.')
    return jsonSuccess({ projects: await listArchivedProjects(actor.id) })
  } catch (err) {
    return handleRouteError(err)
  }
}
