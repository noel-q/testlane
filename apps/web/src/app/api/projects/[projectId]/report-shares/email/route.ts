import { emailReportShare } from '@testlane/db/services/report-share'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { emailReportShareBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleMailDrain } from '@/lib/api/kick-mail-drain'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * POST — create a frozen report share and email the link (SN-18a).
 * Uses ReportShareService TTL; no separate email-link expiry.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = emailReportShareBodySchema.parse(await request.json())

    const share = await emailReportShare({
      actorId: actor.id,
      projectId,
      toEmail: body.to,
      title: body.title,
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      rangeRuns: body.rangeRuns,
      compare: body.compare,
    })
    scheduleMailDrain()

    return jsonSuccess(share, 201)
  } catch (err) {
    return handleRouteError(err)
  }
}
