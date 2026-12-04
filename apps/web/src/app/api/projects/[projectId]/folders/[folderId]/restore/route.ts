import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from '@testlane/db/services/bulk-job'
import { countFolderRestoreCases, restoreFolder } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ projectId: string; folderId: string }> }

/**
 * POST /api/projects/:projectId/folders/:folderId/restore — VF-18 recycle-bin restore. WI-163: the cases deleted
 * with the folder come back into it, `{ restoredFolderCount, restoredCaseCount }`. With BULK_JOB_SYNC_THRESHOLD or
 * more, the folders are restored here and a restore_folder job brings the cases back: 202 `{ jobId, status,
 * caseCount, restoredFolderCount }`. BUG-499: the folders and the job commit in one transaction, so a refused job
 * (a project archived meanwhile, 409 PROJECT_NOT_ACTIVE) leaves the folders in the bin with their cases.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId, folderId } = await context.params
    const caseCount = await countFolderRestoreCases({ actorId: actor.id, projectId, folderId })
    if (caseCount >= BULK_JOB_SYNC_THRESHOLD) {
      const result = await restoreFolder({
        actorId: actor.id,
        projectId,
        folderId,
        deferCases: (tx, restoredFolderIds) =>
          enqueueBulkJob(
            {
              projectId,
              actorId: actor.id,
              jobType: 'bulk_cases',
              payload: { action: 'restore_folder', scope: { folderId }, withFolders: true, restoredFolderIds },
            },
            tx,
          ),
      })
      // After the commit: a drain kicked inside the transaction couldn't see the job.
      scheduleBulkJobDrain()
      return jsonSuccess(
        { jobId: result.job!.id, status: result.job!.status, caseCount, restoredFolderCount: result.restoredFolderCount },
        202,
      )
    }
    const result = await restoreFolder({ actorId: actor.id, projectId, folderId })
    return jsonSuccess({ restoredFolderCount: result.restoredFolderCount, restoredCaseCount: result.restoredCaseCount })
  } catch (err) {
    return handleRouteError(err)
  }
}
