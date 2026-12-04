import { IMPORT_ROUTE_PERMISSION_MESSAGE, assertImportWrite } from '@testlane/db/import/import-fields'
import { TestinyError, isTestinyEnabled } from '@testlane/db/testiny/connect'
import { startTestinyImport } from '@testlane/db/services/testiny-import-start'
import { resolveSessionActor } from '@/lib/api/session'
import { assertTokenMayCreateFields, TOKEN_SCOPE_MESSAGES, testinyStartCreatesFields, tokenMayAddFieldOptions, tokenMayCreateUsers } from '@/lib/api/token-scope'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { testinyStartBodySchema } from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * WI-141: import one Testiny project, or a selection of it (WI-175), into this Testlane project as a background job.
 * Gated as Connect (a browser session or an API key, WI-177; the import permission; `TESTINY_ALLOWED_HOSTS`). Any project may be the target
 * (WI-176); one from another Testiny host or organisation than its earlier import is refused (409
 * TESTINY_SOURCE_MISMATCH, BUG-430), and no other import may be running. The key goes into the job encrypted and is wiped when
 * the job ends; it is never stored elsewhere, returned or logged.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    if (!isTestinyEnabled()) throw new TestinyError('TESTINY_DISABLED', 'Not found.')
    await assertImportWrite(actor.id, IMPORT_ROUTE_PERMISSION_MESSAGE)
    const { projectId } = await context.params
    const body = testinyStartBodySchema.parse(await request.json())
    // WI-188 rider: a project-limited key can't add to the organisation: no fields (refused before the job is queued) and
    // no users (BUG-469: its job skips them, with a report warning each), and no options on existing fields (BUG-570: its
    // job leaves an unlisted value off the case, with a report warning each). Set from the key, never from the body.
    assertTokenMayCreateFields(actor.tokenAccess, testinyStartCreatesFields(body.options), TOKEN_SCOPE_MESSAGES.testinyCreatesFields)
    const started = await startTestinyImport({
      actorId: actor.id,
      projectId,
      ...body,
      createUsers: tokenMayCreateUsers(actor.tokenAccess),
      addFieldOptions: tokenMayAddFieldOptions(actor.tokenAccess),
    })
    scheduleBulkJobDrain()
    return jsonSuccess(started, 202)
  } catch (err) {
    return handleRouteError(err)
  }
}
