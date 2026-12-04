import { InsufficientPermissionsError, isSuperAdminLevel } from '@testlane/db/rbac/assert-min-role'
import { HelpServiceError, listHelpSyncLog, runHelpSyncNow } from '@testlane/db/services/help'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

function assertSuperAdmin(level: number): void {
  if (!isSuperAdminLevel(level)) throw new InsufficientPermissionsError('Only a Super Admin can sync Help.')
}

/**
 * GET /api/admin/help/sync — N-WI-12 (Help page): the last 10 Help syncs from BookStack, newest first (outcome,
 * counts, warnings; never a BookStack token). Help is platform-wide, so these rows belong to no org. Super Admin
 * only; everyone else 403.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    assertSuperAdmin(actor.level)
    return jsonSuccess(await listHelpSyncLog(10))
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST /api/admin/help/sync — N-WI-12: a Super Admin's Sync now. Copies the Testlane book's pages tagged `testlane-help`
 * (and their images and videos) into Testlane and answers the sync's log row; `not_configured` while the BOOKSTACK_*
 * variables are unset. Holds the `help.bookstack-sync` job's lease: 409 HELP_SYNC_BUSY while a sync runs. Browser
 * session only.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    assertSuperAdmin(actor.level)
    return jsonSuccess(await runHelpSyncNow(actor.id))
  } catch (err) {
    if (err instanceof HelpServiceError) return jsonError(err.code, err.message, err.status)
    return handleRouteError(err)
  }
}
