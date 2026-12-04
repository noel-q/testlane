import { importCasesBulkByName } from '@testlane/db/import/field-names'
import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { resolveSessionActor } from '@/lib/api/session'
import { assertTokenMayCreateFields, TOKEN_SCOPE_MESSAGES } from '@/lib/api/token-scope'
import { readJsonWithLimit } from '@/lib/api/read-json-limited'
import { handleBulkRouteError } from '@/lib/api/errors'
import { importCasesBulkBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * WI-99: create or update up to 500 cases by external ID (import permission); one outcome per item. WI-177: values may
 * also come by field name (`customFieldValuesByName`), with `createMissingFields` and `fields` to make the missing ones;
 * a name that resolves to no field is that item's `FIELD_NOT_FOUND`.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    // The import gate before the body is read: without the permission nothing is parsed.
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const body = importCasesBulkBodySchema.parse(await readJsonWithLimit(request))
    // WI-188 rider: a project-limited key can't create organisation fields; refused before anything is written.
    assertTokenMayCreateFields(actor.tokenAccess, body.createMissingFields === true, TOKEN_SCOPE_MESSAGES.importCreatesFields)
    return jsonSuccess(
      await importCasesBulkByName({ actorId: actor.id, projectId, items: body.items, createMissingFields: body.createMissingFields, fields: body.fields }),
    )
  } catch (err) {
    return handleBulkRouteError(err)
  }
}
