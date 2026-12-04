import { InsufficientPermissionsError, isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import {
  MailConfigError,
  MailError,
  sendMail,
  verifySmtp,
} from '@testlane/db/mail/transport'
import { loadAdminMailConfig, loadAdminMailConfigForTestSend } from '@testlane/db/services/admin-mail-settings'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { sendTestEmailBodySchema } from '@/lib/api/schemas'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

function assertRouteAdmin(level: number): void {
  if (!isOrgAdminLevel(level)) {
    throw new InsufficientPermissionsError('Insufficient permissions for this action.')
  }
}

/**
 * GET /api/admin/email/test — admin-only SMTP status (no send).
 * Reports the actor-org DB→env resolved config and optionally verifies it.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    assertRouteAdmin(actor.level)
    const config = await loadAdminMailConfig(actor.id)

    const url = new URL(request.url)
    const doVerify = url.searchParams.get('verify') === '1'
    if (!doVerify) {
      return jsonSuccess({
        configured: true,
        verified: null,
        host: config.host,
        port: config.port,
        from: config.from,
        encryption: config.encryption,
        authConfigured: Boolean(config.auth),
      })
    }

    const result = await verifySmtp(config)
    return jsonSuccess({
      configured: true,
      verified: true,
      ...result,
    })
  } catch (err) {
    if (err instanceof MailConfigError) {
      return jsonError('SMTP_NOT_CONFIGURED', err.message, 503)
    }
    if (err instanceof MailError) {
      return jsonError(err.code, err.message, err.code === 'SMTP_NOT_CONFIGURED' ? 503 : 502)
    }
    return handleRouteError(err)
  }
}

/**
 * POST /api/admin/email/test — test send. Super Admin, browser session only (BUG-286).
 * Body: { to: string, subject?: string, text?: string }
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'A test email can only be sent from a signed-in browser session, not with an API token.')
    assertRouteAdmin(actor.level)
    const config = await loadAdminMailConfigForTestSend(actor.id)

    const body = sendTestEmailBodySchema.parse(await request.json())
    const result = await sendMail(
      {
        to: body.to,
        subject: body.subject ?? 'Testlane SMTP test',
        text:
          body.text ??
          `Testlane SMTP test message sent at ${new Date().toISOString()} by user ${actor.id}.`,
      },
      config,
    )

    return jsonSuccess({
      ok: true,
      messageId: result.messageId,
      to: body.to,
      from: config.from,
    })
  } catch (err) {
    if (err instanceof MailConfigError) {
      return jsonError('SMTP_NOT_CONFIGURED', err.message, 503)
    }
    if (err instanceof MailError) {
      return jsonError(err.code, err.message, err.code === 'SMTP_NOT_CONFIGURED' ? 503 : 502)
    }
    return handleRouteError(err)
  }
}
