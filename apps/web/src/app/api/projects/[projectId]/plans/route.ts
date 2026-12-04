import { JobInProgressError } from '@testlane/db/bulk-jobs/job-guard'
import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from '@testlane/db/services/bulk-job'
import {
  countCreatePlanCases,
  createBuildingPlan,
  createPlan,
  listPlans,
  PlanBuildingError,
  type CreatePlanInput,
} from '@testlane/db/services/test-plan'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { createPlanBodySchema, listPlansQuerySchema, parseExternalRefQuery } from '@/lib/api/schemas'
import { jsonCreated, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = listPlansQuerySchema.parse({
      limit: searchParams.get('limit') ?? undefined,
      offset: searchParams.get('offset') ?? undefined,
      archived: searchParams.get('archived') ?? undefined,
      planRef: searchParams.get('planRef') ?? undefined,
    })

    const { plans, hasMore } = await listPlans(actor.id, projectId, {
      limit: query.limit,
      offset: query.offset,
      archived: query.archived,
      externalRef: parseExternalRefQuery(searchParams),
      // WI-21: a plan link's lookup by key; the WI-90 import-id pair wins when both are given.
      planRef: query.planRef,
    })

    return jsonSuccess({ plans, hasMore })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createPlanBodySchema.parse(await request.json())

    const input: CreatePlanInput = {
      actorId: actor.id,
      projectId,
      title: body.title,
      description: body.description,
      environment: body.environment,
      ownerId: body.ownerId,
      assigneeIds: body.assigneeIds,
      caseIds: body.caseIds,
      queryDefinition: body.queryDefinition,
      externalSource: body.externalSource,
      externalId: body.externalId,
      createdAt: body.createdAt,
      createdBy: body.createdBy,
      updatedAt: body.updatedAt,
    }

    // F1/FU-1: a plan of BULK_JOB_SYNC_THRESHOLD cases or more is written hidden and built by a plan_set_cases job
    // (202 with the job, as POST /api/runs answers for a large run); it shows, whole, when the job is done.
    const caseCount = await countCreatePlanCases(input)
    if (caseCount >= BULK_JOB_SYNC_THRESHOLD) {
      const result = await createBuildingPlan(input, (tx, planId, fields) =>
        enqueueBulkJob(
          { projectId, actorId: actor.id, jobType: 'plan_set_cases', payload: { planId, ...fields } as Record<string, unknown> },
          tx,
        ),
      )
      if (result.kind === 'existing') return jsonCreated(result.plan)
      if (result.kind === 'building') {
        // An import re-send while the plan builds: the same job again, never a second plan. Another user's job can't
        // be polled by this caller (`getBulkJob` is actor-only), so it is a 409, as for a run.
        if (!result.job) throw new PlanBuildingError()
        if (result.job.actorId !== actor.id) throw new JobInProgressError()
        return jsonSuccess(
          { jobId: result.job.id, status: result.job.status, caseCount, planId: result.planId, planRef: result.planRef },
          202,
        )
      }
      scheduleBulkJobDrain()
      return jsonSuccess({ jobId: result.jobId, status: 'queued', caseCount, planId: result.planId, planRef: result.planRef }, 202)
    }

    const plan = await createPlan(input)
    return jsonCreated(plan)
  } catch (err) {
    return handleRouteError(err)
  }
}
