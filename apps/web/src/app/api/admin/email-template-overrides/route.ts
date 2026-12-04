import {
  getAllEmailTemplateOverrides,
  updateEmailTemplateOverride,
} from '@testlane/db/services/email-template-overrides'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { z } from 'zod'

export const dynamic = 'force-dynamic'

const updateEmailTemplateOverrideBodySchema = z.object({
  templateKey: z.enum([
    'auth.invite',
    'auth.invite-sso',
    'auth.password_reset',
    'auth.password_changed',
    'auth.password_expiry_warning',
    'auth.account_disabled',
    'report.share',
  ]),
  customSubject: z.string().nullable().optional(),
  customBody: z.string().nullable().optional(),
})

/** GET /api/admin/email-template-overrides — all template overrides (global admin+ only). */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const overrides = await getAllEmailTemplateOverrides(actor.id)
    return jsonSuccess(overrides)
  } catch (err) {
    return handleRouteError(err)
  }
}

/** PATCH /api/admin/email-template-overrides — upsert template override (global admin+, browser session only: BUG-293). */
export async function PATCH(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, 'Email templates can only be changed from a signed-in browser session, not with an API token.')
    const body = updateEmailTemplateOverrideBodySchema.parse(await request.json())
    const override = await updateEmailTemplateOverride({
      actorId: actor.id,
      templateKey: body.templateKey,
      customSubject: body.customSubject ?? null,
      customBody: body.customBody ?? null,
    })
    return jsonSuccess(override)
  } catch (err) {
    return handleRouteError(err)
  }
}
