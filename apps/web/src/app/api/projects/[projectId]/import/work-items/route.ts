import { importWorkItemsBulk } from '@testlane/db/services/import-work-items'
import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { resolveSessionActor } from '@/lib/api/session'
import { readJsonWithLimit } from '@/lib/api/read-json-limited'
import { handleBulkRouteError } from '@/lib/api/errors'
import { importWorkItemsBulkBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/** WI-151: create up to 500 Testiny defects and requirements from cached Jira fields (import permission); never calls Jira. */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    // The import gate before the body is read: without the permission nothing is parsed.
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const body = importWorkItemsBulkBodySchema.parse(await readJsonWithLimit(request))
    return jsonSuccess(await importWorkItemsBulk({ actorId: actor.id, projectId, items: body.items }))
  } catch (err) {
    return handleBulkRouteError(err)
  }
}
