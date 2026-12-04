import { importRunCaseHistory } from '@testlane/db/services/execution'
import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { resolveSessionActor } from '@/lib/api/session'
import { PayloadTooLargeError, readJsonWithLimit } from '@/lib/api/read-json-limited'
import { handleRouteError } from '@/lib/api/errors'
import { getRunProjectId } from '@testlane/db'
import { importRunCaseEventsBodySchema } from '@/lib/api/schemas'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ runId: string; runCaseId: string }>
}

/** WI-95: import a run case's result history (import permission only; refused when it already has one). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { runId, runCaseId } = await context.params
    // The import gate before the body is read (with a size cap, as the bulk routes) or the run looked up.
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const body = importRunCaseEventsBodySchema.parse(await readJsonWithLimit(request))
    const projectId = await getRunProjectId(runId)
    if (!projectId) {
      return jsonError('RUN_NOT_FOUND', `Test run not found: ${runId}`, 404)
    }
    const result = await importRunCaseHistory({
      projectId,
      testRunId: runId,
      testRunCaseId: runCaseId,
      actorId: actor.id,
      items: body.items,
    })
    return jsonSuccess(result)
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonError('PAYLOAD_TOO_LARGE', err.message, 413)
    }
    return handleRouteError(err)
  }
}
