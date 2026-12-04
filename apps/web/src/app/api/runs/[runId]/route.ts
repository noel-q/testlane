import { getRunDetail } from '@testlane/db/services/run-read'
import { updateRun } from '@testlane/db/services/test-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { getRunDetailQuerySchema, updateRunBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'
import { assertResultsKeyMayCloseRun, assertResultsKeyMayPatchRun } from '@/lib/api/token-scope'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = getRunDetailQuerySchema.parse({
      projectId: searchParams.get('projectId') ?? undefined,
    })

    const detail = await getRunDetail({
      actorId: actor.id,
      projectId: query.projectId,
      runId,
    })

    return jsonSuccess(detail)
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * Patch a run's lifecycle status (seal / reopen / permanent archive) and/or
 * small metadata fields (title, dueDate). Archive (`status: 'archived'`) is
 * sealed-only and does not start a Recycle Bin countdown. Delete/recycle is
 * POST /api/runs/[runId]/recycle. A Run results API key may only close a run
 * (`status: 'sealed'`, nothing else), and never an archived one (that close is Unarchive); anything else is
 * 403 TOKEN_SCOPE (WI-192).
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    const body = updateRunBodySchema.parse(await request.json())
    assertResultsKeyMayPatchRun(actor.tokenAccess, body)

    const result = await updateRun({
      projectId: body.projectId,
      runId,
      actorId: actor.id,
      status: body.status,
      title: body.title,
      description: body.description,
      dueDate: body.dueDate,
      sealedAt: body.sealedAt,
      sealedBy: body.sealedBy,
      updatedAt: body.updatedAt,
      milestoneId: body.milestoneId,
      // WI-192: a Run results key can't unarchive (sealed on an archived run), checked before any write.
      beforeWrite: ({ status }) => assertResultsKeyMayCloseRun(actor.tokenAccess, status),
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
