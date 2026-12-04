import {
  isLibraryBulkScope,
  normalizeCaseBulkActionScope,
  normalizeCaseBulkScope,
  previewBulkCases,
  previewCaseTransfer,
} from '@testlane/db/services/test-case'
import { previewAddCasesToRun } from '@testlane/db/services/test-run'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { addToRunPreviewBodySchema, bulkCasesPreviewBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * BUG-166: the number of cases a bulk action would change, and what it would skip,
 * so a confirmation shows the server's count. Same permission and resolver as the
 * action; changes nothing and writes no audit row.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const raw: unknown = await request.json()
    if (raw && typeof raw === 'object' && (raw as { action?: unknown }).action === 'add_to_run') {
      // WI-12: Add to run's own permission and resolver (cases already in the run are skipped).
      const body = addToRunPreviewBodySchema.parse(raw)
      return jsonSuccess(
        await previewAddCasesToRun({
          actorId: actor.id,
          projectId,
          runId: body.runId,
          caseIds: body.caseIds,
          scope: body.scope ? normalizeCaseBulkScope(body.scope) : undefined,
        }),
      )
    }
    const body = bulkCasesPreviewBodySchema.parse(raw)
    const scope = body.scope ? normalizeCaseBulkActionScope(body.scope) : undefined
    const targetProjectId = body.targetProjectId ?? projectId
    const transfer =
      body.action === 'copy'
        ? targetProjectId !== projectId || body.withFolders === true
        : body.action === 'move' && targetProjectId !== projectId
    if (transfer) {
      // SN-17: a copy or move to another project, or a folder copy, checks the transfer's permissions.
      return jsonSuccess(
        await previewCaseTransfer({
          actorId: actor.id,
          projectId,
          targetProjectId,
          kind: body.action === 'move' ? 'move' : 'copy',
          caseIds: body.caseIds,
          scope: isLibraryBulkScope(scope) ? scope : undefined,
          withFolders: body.withFolders,
        }),
      )
    }
    const result = await previewBulkCases({
      actorId: actor.id,
      projectId,
      action: body.action,
      caseIds: body.caseIds,
      scope,
      assignedTo: body.assignedTo,
      set: body.set,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
