import { importResultsBulk } from '@testlane/db/services/import-bulk'
import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { resolveSessionActor } from '@/lib/api/session'
import { readJsonWithLimit } from '@/lib/api/read-json-limited'
import { handleBulkRouteError } from '@/lib/api/errors'
import { getRunProjectId } from '@testlane/db'
import { importResultsBulkBodySchema } from '@/lib/api/schemas'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string }>
}

/** WI-99: record up to 500 results (with step results) on an active run (import permission); one outcome per item. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId } = await context.params
    // The import gate before the body is read or the run looked up.
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const body = importResultsBulkBodySchema.parse(await readJsonWithLimit(request))
    const projectId = await getRunProjectId(runId)
    if (!projectId) {
      return jsonError('RUN_NOT_FOUND', `Test run not found: ${runId}`, 404)
    }
    return jsonSuccess(await importResultsBulk({ actorId: actor.id, projectId, testRunId: runId, items: body.items }))
  } catch (err) {
    return handleBulkRouteError(err)
  }
}
