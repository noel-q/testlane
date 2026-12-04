import { getActorOrgAccess, InsufficientPermissionsError, isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import {
  drainOutbox,
  getEmailQueueSummary,
  isMailSendingDisabled,
} from '@testlane/db/services/email'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

function assertRouteAdmin(level: number): void {
  if (!isOrgAdminLevel(level)) {
    throw new InsufficientPermissionsError('Insufficient permissions for this action.')
  }
}

/**
 * GET /api/admin/email/queue — admin-only outbox summary (N-WI-1): counts per
 * status, queued rows too old to send, whether sending is switched off, and
 * the 20 newest rows of every status, each with sentAt (no bodies, no reply
 * tokens).
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    // WI-109: the org the admin is working in; a Super Admin also sees system mail (no org).
    const access = await getActorOrgAccess(actor.id)
    if (!access) throw new InsufficientPermissionsError('Insufficient permissions for this action.')
    return jsonSuccess(await getEmailQueueSummary({ orgId: access.orgId, includeSystem: access.isSuperAdmin }))
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * POST /api/admin/email/queue — admin-only "Send queued email now" (N-WI-1).
 * Session-checked, unlike the token-only /api/mail/drain. 409 while
 * SCHEDULER_DISABLED_JOBS has mail.drain.
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    if (isMailSendingDisabled()) {
      return jsonError(
        'MAIL_SENDING_DISABLED',
        'Email sending is switched off on this server (SCHEDULER_DISABLED_JOBS).',
        409,
      )
    }
    return jsonSuccess(await drainOutbox({ limit: 50 }))
  } catch (err) {
    return handleRouteError(err)
  }
}
