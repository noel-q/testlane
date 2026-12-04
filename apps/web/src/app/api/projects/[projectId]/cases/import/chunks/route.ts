import { appendBulkJobChunk } from '@testlane/db/services/bulk-job'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { importJobChunkBodySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = importJobChunkBodySchema.parse(await request.json())
    await appendBulkJobChunk({
      jobId: body.jobId,
      actorId: actor.id,
      projectId,
      chunkIndex: body.chunkIndex,
      rows: body.rows,
    })
    return jsonSuccess({ ok: true })
  } catch (err) {
    return handleRouteError(err)
  }
}
