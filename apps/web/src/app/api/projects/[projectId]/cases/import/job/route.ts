import { enqueueBulkJob } from '@testlane/db/services/bulk-job'
import { assertNoOtherActiveImport } from '@testlane/db/bulk-jobs/job-guard'
import {
  ImportSessionServiceError,
  snapshotImportSession,
} from '@testlane/db/services/import-session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { importJobStartBodySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = importJobStartBodySchema.parse(await request.json())
    const snapshot = snapshotImportSession(body.importId)
    if (snapshot.projectId !== projectId || snapshot.actorId !== actor.id) {
      throw new ImportSessionServiceError('Import session not found.', 'IMPORT_SESSION_NOT_FOUND')
    }
    // BUG-230: not while another import into this project runs (its own session has no job yet).
    await assertNoOtherActiveImport(projectId, body.importId)
    const job = await enqueueBulkJob({
      projectId,
      actorId: actor.id,
      jobType: 'import_run',
      ready: false,
      payload: {
        importId: body.importId,
        totalRows: body.totalRows,
        estimatedBatches: body.estimatedBatches,
        sessionSnapshot: snapshot,
      } as Record<string, unknown>,
    })
    return jsonSuccess({ jobId: job.id, status: job.status })
  } catch (err) {
    return handleRouteError(err)
  }
}
