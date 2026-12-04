import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { TestinyError, isTestinyEnabled, listTestinyFolders } from '@testlane/db/testiny/connect'
import { assertPermission } from '@testlane/db/rbac/assert-min-role'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { testinyFoldersBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * WI-175: the folders of one Testiny project (`{ id, title, parentId }`), for the Import dialog's Choose cases step.
 * Gated as Connect: a browser session or an API key (WI-177), the import permission, `TESTINY_ALLOWED_HOSTS` (unset: 404). The key is used for
 * this request and never stored, returned or logged. BUG-559: the caller's create access to the project in the path is
 * checked before the body is read or Testiny is called (403 otherwise), as Connect does (BUG-470).
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    if (!isTestinyEnabled()) throw new TestinyError('TESTINY_DISABLED', 'Not found.')
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const { projectId } = await context.params
    await assertPermission(actor.id, projectId, 'testCases', 'create')
    const body = testinyFoldersBodySchema.parse(await request.json())
    return jsonSuccess(await listTestinyFolders(body))
  } catch (err) {
    return handleRouteError(err)
  }
}
