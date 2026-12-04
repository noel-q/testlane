import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { TestinyError, connectTestiny, isTestinyEnabled } from '@testlane/db/testiny/connect'
import { projectHoldsOtherCases } from '@testlane/db/services/testiny-import-start'
import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { testinyConnectBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * WI-141: who a Testiny API key belongs to and which Testiny projects it can see, with case counts. A browser
 * session or a Testlane API key (WI-177, decision D-D; the key's own access level and projects apply) and the import
 * permission; the address must be on `TESTINY_ALLOWED_HOSTS` (unset: 404). The key is
 * used for this request and never stored, returned or logged. `target.hasOtherCases` says whether this Testlane project
 * holds cases an earlier Testiny import didn't make (WI-176: the dialog's "Inside a new folder" default). BUG-470: the
 * caller's create access to the project is checked before Testiny is called (403 otherwise).
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    if (!isTestinyEnabled()) throw new TestinyError('TESTINY_DISABLED', 'Not found.')
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'testCases', 'create')
    const body = testinyConnectBodySchema.parse(await request.json())
    const connection = await connectTestiny(body)
    return jsonSuccess({ ...connection, target: { hasOtherCases: await projectHoldsOtherCases(actor.id, projectId) } })
  } catch (err) {
    return handleRouteError(err)
  }
}
