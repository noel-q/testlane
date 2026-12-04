import { markBulkJobReady } from '@testlane/db/services/bulk-job'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { jsonSuccess } from '@/lib/api/response'
import { importJobReadyBodySchema } from '@/lib/api/schemas'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = importJobReadyBodySchema.parse(await request.json())
    const job = await markBulkJobReady(body.jobId, actor.id, projectId)
    scheduleBulkJobDrain()
    return jsonSuccess({ jobId: job.id, status: job.status, ready: job.ready })
  } catch (err) {
    return handleRouteError(err)
  }
}
