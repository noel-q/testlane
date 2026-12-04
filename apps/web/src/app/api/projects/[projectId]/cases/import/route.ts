import { importCases } from '@testlane/db/services/test-case'
import { recordImportReportSafe } from '@testlane/db/services/import-report'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { importCasesBodySchema } from '@/lib/api/schemas'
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
    const body = importCasesBodySchema.parse(await request.json())
    // WI-188 rider (BUG-555): a project-limited key can't create organisation fields; refused before anything is written.
    assertTokenMayCreateFields(actor.tokenAccess, csvImportCreatesFields(body), TOKEN_SCOPE_MESSAGES.importBatchCreatesFields)
    const result = await importCases({
      actorId: actor.id,
      projectId,
      rows: body.rows,
      newCustomFields: body.newCustomFields,
    })

    await recordImportReportSafe({
      projectId,
      actorId: actor.id,
      createdCount: result.created,
      errors: result.errors,
      folderCount: result.foldersCreated.length,
      totalSteps: result.totalSteps,
      fallbackRowCount: result.fallbackRowCount,
      sourceRowCount: body.rows.length,
    })

    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
