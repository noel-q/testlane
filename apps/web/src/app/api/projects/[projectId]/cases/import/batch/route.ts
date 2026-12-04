import { applyImportBatch } from '@testlane/db/services/import-session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { importBatchBodySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = importBatchBodySchema.parse(await request.json())
    const result = await applyImportBatch({
      actorId: actor.id,
      projectId,
      importId: body.importId,
      batchIndex: body.batchIndex,
      rows: body.rows,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
