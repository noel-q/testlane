import { importCaseCommentsBulk } from '@testlane/db/services/import-bulk'
import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { resolveSessionActor } from '@/lib/api/session'
import { readJsonWithLimit } from '@/lib/api/read-json-limited'
import { handleBulkRouteError } from '@/lib/api/errors'
import { importCaseCommentsBulkBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** WI-99: add up to 500 case comments with external IDs (import permission); one outcome per item. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    // The import gate before the body is read: without the permission nothing is parsed.
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const body = importCaseCommentsBulkBodySchema.parse(await readJsonWithLimit(request))
    return jsonSuccess(await importCaseCommentsBulk({ actorId: actor.id, projectId, items: body.items }))
  } catch (err) {
    return handleBulkRouteError(err)
  }
}
