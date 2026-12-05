import { isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import { isWorkspaceResetAllowed, resetWorkspace } from '@testlane/db/services/workspace-reset'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { workspaceResetBodySchema } from '@/lib/api/schemas'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/reset — reports whether the reset capability is enabled in
 * this environment, so the client can hide the section instead of offering
 * buttons that can only fail (VF-28). Reads the same
 * isWorkspaceResetAllowed() the POST gate reads.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    return jsonSuccess({
      allowed: isWorkspaceResetAllowed() && isOrgAdminLevel(actor.level),
    })
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST /api/admin/reset — wipe everything and re-insert the default seed
 * baseline (Demo Project fully seeded + Web App/Mobile App/Admin Portal/Payments API/Billing empty).
 * Super Admin only and disabled unless ALLOW_WORKSPACE_RESET=true (both
 * enforced in the service). Local-dev/demo tool only. BUG-169: browser session
 * only, and the body's `confirmedCounts` must equal a fresh count.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor)
    const body = workspaceResetBodySchema.parse(await request.json())
    await resetWorkspace(actor.id, body.confirmedCounts)
    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
