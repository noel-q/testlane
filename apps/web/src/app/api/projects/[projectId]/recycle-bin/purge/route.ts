/**
 * POST /api/projects/:projectId/recycle-bin/purge
 *
 * Session-authenticated manual purge (Super Admin) of one recycled row
 * (`entityId`), or a bulk of up to 1,000 ids (`entityIds`). Nothing expires on
 * its own (G7). The answer's `deleted` says whether the rows are gone (cases and
 * runs only with ALLOW_TRUE_PURGE). A run of 1,000 or more run cases is queued as a
 * run_purge job (G7, D-a): a single purge answers 202 with `jobId`, a bulk one lists
 * `jobs`, and the drain is kicked once.
 *
 * GET: `{ trueDelete }`, whether a case or run purge deletes for real here, for
 * the confirmation's wording.
 */
import { z } from 'zod'
import { purgeFolderNow, purgeCaseNow } from '@testlane/db/services/test-case'
import { purgeRunNow } from '@testlane/db/services/test-run'
import { purgePlanNow } from '@testlane/db/services/test-plan'
import { isTruePurgeEnabled } from '@testlane/db/services/recycle-bin'
import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import {
  RECYCLE_BIN_BULK_MAX_IDS,
  runRecycleBinBulk,
} from '../bulk-ops'

export const dynamic = 'force-dynamic'

const entityTypeSchema = z.enum(['folder', 'test_case', 'test_run', 'test_plan'])

const bodySchema = z
  .object({
    entityType: entityTypeSchema,
    entityId: z.string().min(1).optional(),
    entityIds: z.array(z.string().min(1)).min(1).max(RECYCLE_BIN_BULK_MAX_IDS).optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.entityId && !value.entityIds?.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'entityId or entityIds is required',
        path: ['entityIds'],
      })
    }
  })

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = bodySchema.parse(await request.json())

    if (body.entityIds?.length) {
      const result = await runRecycleBinBulk({
        actorId: actor.id,
        projectId,
        entityType: body.entityType,
        entityIds: body.entityIds,
        action: 'purge',
      })
      if (result.jobs.length > 0) scheduleBulkJobDrain()
      return jsonSuccess({
        entityType: result.entityType,
        purgedCount: result.succeeded.length,
        succeeded: result.succeeded,
        failed: result.failed,
        deleted: result.deleted,
        jobs: result.jobs,
      })
    }

    const entityId = body.entityId!
    const result = await (async () => {
      switch (body.entityType) {
        case 'folder':
          return purgeFolderNow(actor.id, projectId, entityId)
        case 'test_case':
          return purgeCaseNow(actor.id, projectId, entityId)
        case 'test_run':
          return purgeRunNow(actor.id, projectId, entityId)
        case 'test_plan':
          return purgePlanNow(actor.id, projectId, entityId)
      }
    })()

    if (result.jobId) {
      scheduleBulkJobDrain()
      return jsonSuccess(result, 202)
    }
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'projects', 'view')
    return jsonSuccess({ trueDelete: isTruePurgeEnabled() })
  } catch (err) {
    return handleRouteError(err)
  }
}
