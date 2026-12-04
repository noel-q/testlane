import { createImportSession } from '@testlane/db/services/import-session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { importSessionBodySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'
import { assertTokenMayCreateFields, csvImportCreatesFields, TOKEN_SCOPE_MESSAGES } from '@/lib/api/token-scope'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = importSessionBodySchema.parse(await request.json())
    // WI-188 rider (BUG-555): a project-limited key can't create organisation fields or add options to them; refused
    // before the session opens, so nothing is written.
    assertTokenMayCreateFields(actor.tokenAccess, csvImportCreatesFields(body), TOKEN_SCOPE_MESSAGES.importSessionCreatesFields)
    const result = await createImportSession({
      actorId: actor.id,
      projectId,
      newCustomFields: body.newCustomFields,
      optionAdditions: body.optionAdditions,
      expectedBatchCount: body.expectedBatchCount,
      migrationMode: body.migrationMode,
      splitMarkedSteps: body.splitMarkedSteps,
      testinyCsvLayout: body.testinyCsvLayout,
      reservedMaxId: body.reservedMaxId,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
