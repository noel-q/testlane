import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from '@testlane/db/services/bulk-job'
import { getPlan, recyclePlan, updatePlanQueuingLargeResolve } from '@testlane/db/services/test-plan'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { updatePlanBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; planId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, planId } = await context.params

    const detail = await getPlan(actor.id, projectId, planId)

    return jsonSuccess(detail)
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, planId } = await context.params
    const patch = updatePlanBodySchema.parse(await request.json())

    // F1/FU-1: new queries that resolve to BULK_JOB_SYNC_THRESHOLD cases or more are written by a plan_set_cases job
    // (202, as PUT …/cases and POST …/resolve already answer at that size); the plan is held until it finishes.
    const result = await updatePlanQueuingLargeResolve(
      { actorId: actor.id, projectId, planId, patch },
      {
        atOrOver: BULK_JOB_SYNC_THRESHOLD,
        enqueue: (id) =>
          enqueueBulkJob({
            projectId,
            actorId: actor.id,
            jobType: 'plan_set_cases',
            payload: { planId: id, resolveStoredQuery: true } as Record<string, unknown>,
          }),
      },
    )
    if (result.kind === 'queued') {
      scheduleBulkJobDrain()
      return jsonSuccess({ jobId: result.jobId, status: result.status, caseCount: result.caseCount }, 202)
    }

    return jsonSuccess(result.plan)
  } catch (err) {
    return handleRouteError(err)
  }
}

/** "Delete" recycles the plan — see TestPlanService.ts's file header. */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, planId } = await context.params

    await recyclePlan({ actorId: actor.id, projectId, planId })

    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
