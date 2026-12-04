import { previewAddSelectionToRun } from '@testlane/db/services/test-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { addSelectionPreviewBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

/**
 * POST /api/runs/:runId/cases/preview — what the case picker's Add would add (large-project-pickers
 * task-01): `{ selected, alreadyInRun, missingRequired: { count, refs, cases, ids? }, addable }`, counted on
 * the server without resolving the selection to ids. `cases` names up to 50 blocked cases with their empty
 * required fields; body `blockedIds: true` adds `ids`, every blocked id up to 5,001 (BUG-423). An automated
 * run reports none blocked, as Add skips none (BUG-483). Same access as adding (run create, the run in this
 * project, writable and active).
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const body = addSelectionPreviewBodySchema.parse(await request.json())
    return jsonSuccess(
      await previewAddSelectionToRun({
        actorId: actor.id,
        projectId: body.projectId,
        runId,
        selection: body.selection,
        blockedIds: body.blockedIds,
      }),
    )
  } catch (err) {
    return handleRouteError(err)
  }
}
