import { BulkJobServiceError, findActiveImportJobForActor } from '@testlane/db/services/bulk-job'
import { publicBulkJob } from '@/lib/api/bulk-job-response'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'
import { resolveSessionActor } from '@/lib/api/session'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const jobType = new URL(request.url).searchParams.get('jobType')
    if (jobType !== 'import') {
      throw new BulkJobServiceError('jobType must be import.', 'INVALID_INPUT')
    }
    const job = await findActiveImportJobForActor(actor.id)
    return jsonSuccess(job ? publicBulkJob(job) : null)
  } catch (err) {
    return handleRouteError(err)
  }
}
