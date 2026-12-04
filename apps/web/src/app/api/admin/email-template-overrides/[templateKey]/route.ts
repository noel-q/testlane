import {
  getEmailTemplateOverride,
  resetEmailTemplateOverride,
} from '@testlane/db/services/email-template-overrides'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import type { EmailTemplateKey } from '@testlane/db/services/email-templates'

export const dynamic = 'force-dynamic'

/** GET /api/admin/email-template-overrides/[templateKey] — single override (global admin+). */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ templateKey: string }> },
) {
  try {
    const actor = await resolveSessionActor(request)
    const { templateKey } = await params
    const override = await getEmailTemplateOverride(
      actor.id,
      templateKey as EmailTemplateKey,
    )
    return jsonSuccess(override)
  } catch (err) {
    return handleRouteError(err)
  }
}

/** DELETE /api/admin/email-template-overrides/[templateKey] — reset to default (global admin+, browser session only: BUG-293). */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ templateKey: string }> },
) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Email templates can only be changed from a signed-in browser session, not with an API token.')
    const { templateKey } = await params
    const override = await resetEmailTemplateOverride(
      actor.id,
      templateKey as EmailTemplateKey,
    )
    return jsonSuccess(override)
  } catch (err) {
    return handleRouteError(err)
  }
}
