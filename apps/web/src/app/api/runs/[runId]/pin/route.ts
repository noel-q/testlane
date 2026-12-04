import { pinAutomatedRun, unpinAutomatedRun } from '@testlane/db/services/automation-settings'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { runPinQuerySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

async function setPin(request: Request, context: RouteContext, pinned: boolean) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const { searchParams } = new URL(request.url)
    const { projectId } = runPinQuerySchema.parse({ projectId: searchParams.get('projectId') ?? undefined })
    const input = { actorId: actor.id, projectId, runId }
    return jsonSuccess(await (pinned ? pinAutomatedRun(input) : unpinAutomatedRun(input)))
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * PUT /api/runs/:runId/pin?projectId= — WI-158b (B5): pin an automated run so the automation retention job keeps it.
 * Needs `testRuns.edit`; a manual run answers 409 NOT_AUTOMATED. Audits `run.pinned`.
 */
export function PUT(request: Request, context: RouteContext) {
  return setPin(request, context, true)
}

/** DELETE /api/runs/:runId/pin?projectId= — unpin it. Audits `run.unpinned`. */
export function DELETE(request: Request, context: RouteContext) {
  return setPin(request, context, false)
}
