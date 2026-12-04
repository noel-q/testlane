import { importCaseWorkItemLinksBulk } from '@testlane/db/services/import-work-items'
import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { resolveSessionActor } from '@/lib/api/session'
import { readJsonWithLimit } from '@/lib/api/read-json-limited'
import { handleBulkRouteError } from '@/lib/api/errors'
import { importCaseWorkItemsBulkBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** WI-151: link up to 500 test cases to defects or requirements, one insert per kind (import permission). */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    // The import gate before the body is read: without the permission nothing is parsed.
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const body = importCaseWorkItemsBulkBodySchema.parse(await readJsonWithLimit(request))
    return jsonSuccess(await importCaseWorkItemLinksBulk({ actorId: actor.id, projectId, items: body.items }))
  } catch (err) {
    return handleBulkRouteError(err)
  }
}
