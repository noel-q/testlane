import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob, findActiveRunCreateJob } from '@testlane/db/services/bulk-job'
import { JobInProgressError } from '@testlane/db/bulk-jobs/job-guard'
import {
  assertCanCreateRun,
  assertRunImportFields,
  assertRunMilestone,
  countCreateRunCases,
  createRun,
  findRunByExternalRef,
} from '@testlane/db/services/test-run'
import { listProjectRunsPage } from '@testlane/db/services/run-read'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { createRunBodySchema, listRunsQuerySchema, parseExternalRefQuery } from '@/lib/api/schemas'
import { jsonCreated, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

const RUN_CREATE_IN_PROGRESS_MESSAGE =
  'A run with this import id is still being created. Try again when its job finishes.'

export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const { searchParams } = new URL(request.url)
    const query = listRunsQuerySchema.parse({
      projectId: searchParams.get('projectId') ?? undefined,
      status: searchParams.get('status') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
      before: searchParams.get('before') ?? undefined,
      beforeId: searchParams.get('beforeId') ?? undefined,
      title: searchParams.get('title') ?? undefined,
    })

    // WI-190: `hasMore` and `next` (the next page's `before` and `beforeId`) beside the runs.
    const page = await listProjectRunsPage({
      actorId: actor.id,
      projectId: query.projectId,
      status: query.status,
      limit: query.limit,
      before: query.before,
      beforeId: query.beforeId,
      title: query.title,
      externalRef: parseExternalRefQuery(searchParams),
    })

    return jsonSuccess(page)
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const body = createRunBodySchema.parse(await request.json())
    const createInput = {
      projectId: body.projectId,
      testPlanId: body.testPlanId,
      createdBy: actor.id,
      name: body.name,
      description: body.description,
      environment: body.environment,
      assigneeIds: body.assigneeIds,
      caseIds: body.caseIds,
      folderId: body.folderId,
      parentRunId: body.parentRunId,
      externalSource: body.externalSource,
      externalId: body.externalId,
      // WI-94: in createInput so a run_create job's payload carries them.
      authorId: body.authorId,
      createdAt: body.createdAt,
      updatedAt: body.updatedAt,
      // WI-100: in createInput so a run_create job's payload carries it.
      milestoneId: body.milestoneId,
      // large-project-pickers task-05: in createInput so a run_create job's payload carries it.
      rerun: body.rerun,
    }
    // BUG-181: the caller may create runs here before anything is counted or queued.
    await assertCanCreateRun(actor.id, body.projectId)
    // WI-94: import-only fields are checked before anything else reads them.
    await assertRunImportFields(actor.id, createInput)
    // WI-90: a re-send with the same import id gets the run back (200), never a second job. A run still
    // being built by its job is returned as it stands.
    if (body.externalSource !== undefined && body.externalId !== undefined) {
      const found = await findRunByExternalRef({
        actorId: actor.id,
        projectId: body.projectId,
        ref: { externalSource: body.externalSource, externalId: body.externalId },
      })
      if (found) return jsonSuccess(found, 200)
    }
    const caseCount = await countCreateRunCases(createInput)
    if (caseCount >= BULK_JOB_SYNC_THRESHOLD) {
      // WI-100: a bad milestone is a 404 now, not a 202 and a failed job.
      await assertRunMilestone(body.projectId, body.milestoneId)
      // WI-105: a re-send while the first send's job is still queued or starting (no run row yet) answers with that
      // job. Another user's job can't be polled by this caller (`getBulkJob` is actor-only), so it is a 409.
      if (body.externalSource !== undefined && body.externalId !== undefined) {
        const active = await findActiveRunCreateJob({
          projectId: body.projectId,
          ref: { externalSource: body.externalSource, externalId: body.externalId },
        })
        if (active) {
          if (active.actorId !== actor.id) throw new JobInProgressError(RUN_CREATE_IN_PROGRESS_MESSAGE)
          return jsonSuccess({ jobId: active.id, status: active.status, caseCount }, 202)
        }
      }
      const { createdBy: _createdBy, ...payload } = createInput
      const job = await enqueueBulkJob({
        projectId: body.projectId,
        actorId: actor.id,
        jobType: body.duplicateOf ? 'run_duplicate' : 'run_create',
        payload: { ...payload, ...(body.duplicateOf ? { duplicateOf: body.duplicateOf } : {}) } as Record<string, unknown>,
      })
      scheduleBulkJobDrain()
      return jsonSuccess({ jobId: job.id, status: job.status, caseCount }, 202)
    }

    const result = await createRun(createInput)
    return jsonCreated(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
