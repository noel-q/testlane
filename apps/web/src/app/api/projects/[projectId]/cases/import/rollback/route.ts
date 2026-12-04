import { enqueueBulkJob, findImportRunJobForSession, importJobCreatedCaseIds } from '@testlane/db/services/bulk-job'
import { assertImportRollbackAllowed, assertNoJobOnReadScopes } from '@testlane/db/bulk-jobs/job-guard'
import { getImportRollbackTargets } from '@testlane/db/services/import-session'
import { assertCanRollbackImport } from '@testlane/db/services/test-case'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { jsonSuccess } from '@/lib/api/response'
import { importRollbackBodySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'
import { ImportSessionServiceError } from '@testlane/db/services/import-session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = importRollbackBodySchema.parse(await request.json())
    // BUG-181: the job's own permission, then only this project's and this actor's
    // import, before anything is counted or queued.
    await assertCanRollbackImport(actor.id, projectId)
    // BUG-229: not while the import still runs, nor while another rollback of it does.
    await assertImportRollbackAllowed(projectId, body.importId)
    // A queued import's job progress is the record of what it created: the
    // in-memory session can be empty or partial on this process (a restart, or
    // another ECS task ran the job), so it is only ever added on top (N-BUG-10).
    const sessionTargets = getImportRollbackTargets(body.importId, projectId, actor.id)
    const importJob = await findImportRunJobForSession(body.importId, actor.id)
    let targets = sessionTargets
    // BUG-466 part 2: the job reads this import's created plans, milestones, requirements and defects itself.
    let importJobId: string | undefined
    if (importJob && importJob.projectId === projectId) {
      importJobId = importJob.id
      const progress = importJob.progressPayload
      const union = (fromJob: string[] | undefined, fromSession: string[] | undefined) =>
        Array.from(new Set([...(fromJob ?? []), ...(fromSession ?? [])]))
      // BUG-346: the job's created cases are in import_created_cases; a job written before that keeps them in its
      // progress, so both are read; BUG-348: so are the cases of a Testiny page a crash cut short.
      const fromJob = await importJobCreatedCaseIds(importJob.id, progress, importJob.projectId)
      targets = {
        createdCaseIds: union(fromJob, sessionTargets?.createdCaseIds),
        createdFolderIds: union(progress?.createdFolderIds, sessionTargets?.createdFolderIds),
        createdFieldIds: union(progress?.createdFieldIds, sessionTargets?.createdFieldIds),
      }
    }
    if (!targets) {
      throw new ImportSessionServiceError(
        'Import session not found. It may have expired or the process restarted.',
        'IMPORT_SESSION_NOT_FOUND',
      )
    }
    // BUG-283: refuse at once while another job holds a folder these cases are in, not as a job that fails.
    await assertNoJobOnReadScopes({
      projectId,
      projectWide: false,
      folderIds: [],
      folderTrees: [],
      caseIds: targets.createdCaseIds,
    })
    const job = await enqueueBulkJob({
      projectId,
      actorId: actor.id,
      jobType: 'import_rollback',
      payload: {
        importId: body.importId,
        scope: body.scope,
        createdCaseIds: targets.createdCaseIds,
        createdFolderIds: targets.createdFolderIds,
        createdFieldIds: targets.createdFieldIds,
        ...(importJobId ? { importJobId } : {}),
      } as Record<string, unknown>,
    })
    scheduleBulkJobDrain()
    return jsonSuccess({ jobId: job.id, status: job.status, caseCount: targets.createdCaseIds.length })
  } catch (err) {
    return handleRouteError(err)
  }
}
