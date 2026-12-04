import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from '@testlane/db/services/bulk-job'
import { assertNoJobOnFolderTree } from '@testlane/db/bulk-jobs/job-guard'
import { previewFolderRecycle, recycleFolder, updateFolder } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { updateFolderBodySchema } from '@/lib/api/schemas'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string; folderId: string }>
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, folderId } = await context.params
    const patch = updateFolderBodySchema.parse(await request.json())
    const folder = await updateFolder({ actorId: actor.id, projectId, folderId, patch })
    return jsonSuccess(folder)
  } catch (err) {
    return handleRouteError(err)
  }
}

/**
 * Recycle the folder and its subtree. `?cases=keep` (the default) moves the subtree's cases to No folder;
 * `?cases=delete` (WI-163) sends them to the case recycle bin with the folder, except cases with run results,
 * which move to No folder. At BULK_JOB_SYNC_THRESHOLD cases to recycle or more, `delete` answers 202 with a
 * `recycle_folder` job that holds the subtree until it ends.
 */
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, folderId } = await context.params
    const casesParam = new URL(request.url).searchParams.get('cases') ?? 'keep'
    if (casesParam !== 'keep' && casesParam !== 'delete') {
      return jsonError('VALIDATION_ERROR', 'cases must be keep or delete.', 400)
    }
    if (casesParam === 'delete') {
      // The delete's own permission and folder check, and the counts that decide inline or job.
      const preview = await previewFolderRecycle({ actorId: actor.id, projectId, folderId })
      if (preview.caseCount - preview.withResultsCount >= BULK_JOB_SYNC_THRESHOLD) {
        // BUG-227: not while another job works on the folder or any folder under it; checked before the job row.
        await assertNoJobOnFolderTree({ projectId, folderId })
        const job = await enqueueBulkJob({
          projectId,
          actorId: actor.id,
          jobType: 'bulk_cases',
          payload: { action: 'recycle_folder', scope: { folderId }, withFolders: true },
        })
        scheduleBulkJobDrain()
        return jsonSuccess({ jobId: job.id, status: job.status, caseCount: preview.caseCount }, 202)
      }
    }
    return jsonSuccess(await recycleFolder({ actorId: actor.id, projectId, folderId, cases: casesParam }))
  } catch (err) {
    return handleRouteError(err)
  }
}
