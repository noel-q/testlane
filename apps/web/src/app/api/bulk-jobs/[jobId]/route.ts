import { getBulkJob } from '@testlane/db/services/bulk-job'
import { publicBulkJob } from '@/lib/api/bulk-job-response'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ jobId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { jobId } = await context.params
    const job = await getBulkJob(jobId, actor.id)
    return jsonSuccess(publicBulkJob(job))
  } catch (err) {
    return handleRouteError(err)
  }
}
