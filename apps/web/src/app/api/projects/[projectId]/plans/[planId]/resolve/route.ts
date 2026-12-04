import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from '@testlane/db/services/bulk-job'
import { countResolvedPlanCases, persistResolvedPlanCases } from '@testlane/db/services/test-plan'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; planId: string }>
}

/** Re-resolve the stored query_definition and rewrite test_plan_cases. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, planId } = await context.params
    const caseCount = await countResolvedPlanCases(actor.id, projectId, planId)
    if (caseCount >= BULK_JOB_SYNC_THRESHOLD) {
      const job = await enqueueBulkJob({
        projectId,
        actorId: actor.id,
        jobType: 'plan_set_cases',
        payload: { planId, resolveStoredQuery: true } as Record<string, unknown>,
      })
      scheduleBulkJobDrain()
      return jsonSuccess({ jobId: job.id, status: job.status, caseCount }, 202)
    }

    const detail = await persistResolvedPlanCases(actor.id, projectId, planId)
    return jsonSuccess(detail)
  } catch (err) {
    return handleRouteError(err)
  }
}
