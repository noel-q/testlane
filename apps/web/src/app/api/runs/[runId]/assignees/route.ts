import { setRunAssignees } from '@testlane/db/services/test-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { setRunAssigneesBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

/**
 * "Run-level assignment" (Task 9 extension) — full replace of the run's
 * assignee set (run_assignees), distinct from per-case assignment.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const body = setRunAssigneesBodySchema.parse(await request.json())

    const result = await setRunAssignees({
      actorId: actor.id,
      projectId: body.projectId,
      runId,
      assigneeIds: body.assigneeIds,
      // BUG-404: check only the people this save adds; a member disabled since stays on the team.
      validateOnlyAdded: true,
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
