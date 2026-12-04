import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from '@testlane/db/services/bulk-job'
import { assertCanEditPlanCases, listPlanCaseIds, setPlanCases } from '@testlane/db/services/test-plan'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { setPlanCasesBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; planId: string }>
}

/**
 * BUG-301: the plan's member case ids in position order (`{ caseIds }`), ids only. The plans list carries
 * counts, not ids; the Plans screen reads this for a plan with no stored query. testPlans.view.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, planId } = await context.params
    const caseIds = await listPlanCaseIds(actor.id, projectId, planId)
    return jsonSuccess({ caseIds })
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * Replace a plan's case membership wholesale, in the given order.
 * Server-side equivalent of the frontend's updatePlan(id, { queries }) —
 * the caller resolves the desired case list (e.g. from folder/condition
 * criteria) before calling this; see TestPlanService.ts's file header for
 * why the server doesn't evaluate queries itself.
 */
export async function PUT(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, planId } = await context.params
    const body = setPlanCasesBodySchema.parse(await request.json())
    // BUG-181: the plan's own checks before a job is queued.
    await assertCanEditPlanCases(actor.id, projectId, planId)

    if (body.caseIds.length >= BULK_JOB_SYNC_THRESHOLD) {
      const job = await enqueueBulkJob({
        projectId,
        actorId: actor.id,
        jobType: 'plan_set_cases',
        payload: { planId, caseIds: body.caseIds } as Record<string, unknown>,
      })
      scheduleBulkJobDrain()
      return jsonSuccess({ jobId: job.id, status: job.status, caseCount: body.caseIds.length }, 202)
    }

    const updated = await setPlanCases({
      actorId: actor.id,
      projectId,
      planId,
      caseIds: body.caseIds,
    })
    return jsonSuccess(updated)
  } catch (err) {
    return handleRouteError(err)
  }
}
