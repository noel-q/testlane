import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { TestinyError, isTestinyEnabled } from '@testlane/db/testiny/connect'
import { planTestinyImportFields } from '@testlane/db/services/testiny-field-plan'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { testinyFieldsBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * WI-177 (D2): the fields a Testiny import would write into this project: one row per Testiny field with the Testlane
 * name and type planned for it and the default choice (`existing` when the project, or the organisation, has a field of
 * that name that can hold the values, else `create`), plus the Testlane fields a choice may name. Gated as Connect. The
 * key is used for this request and never stored, returned or logged.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    if (!isTestinyEnabled()) throw new TestinyError('TESTINY_DISABLED', 'Not found.')
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const { projectId } = await context.params
    const body = testinyFieldsBodySchema.parse(await request.json())
    return jsonSuccess(await planTestinyImportFields({ actorId: actor.id, projectId, ...body }))
  } catch (err) {
    return handleRouteError(err)
  }
}
