import { after } from 'next/server'
import { kickDrainBulkJobs } from '@testlane/db/services/bulk-job'

/**
 * Start processing queued bulk jobs after the HTTP response is sent.
 * Not an in-process setInterval — one-shot, serialized inside BulkJobService.
 * The shared-secret drain route remains the scheduler/reclaim path.
 * `excludeIds` (BUG-205): jobs the chain leaves to a later drain, e.g. the manual route's re-queued failures.
 */
export function scheduleBulkJobDrain(excludeIds?: string[]): void {
  after(() => kickDrainBulkJobs(excludeIds && excludeIds.length > 0 ? { excludeIds } : undefined))
}
