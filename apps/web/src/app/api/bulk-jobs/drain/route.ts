/**
 * POST /api/bulk-jobs/drain — external-scheduler trigger for the bulk_jobs
 * queue (BUG-107 / BUG-123 / BUG-126).
 *
 * Same rejected-alternative rationale as /api/mail/drain: this app runs as a
 * Next.js standalone server on ECS with no supervised background worker, so
 * an in-process setInterval would multiply on scale-out and die on recycle.
 * A route is observable and curl-able. Enqueue handlers also kick drain once
 * via next/server `after()` so user-initiated jobs start without waiting for
 * EventBridge — matching mail/recycle, that scheduler is still OPEN.
 *
 * Auth — one path only: shared-secret header `x-testlane-bulk-job-token`
 * compared to BULK_JOB_DRAIN_TOKEN with timingSafeEqual. Do not reuse
 * MAIL_DRAIN_TOKEN.
 */
import { timingSafeEqual } from 'node:crypto'
import { drainBulkJobs } from '@testlane/db/services/bulk-job'
import { handleRouteError } from '@/lib/api/errors'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { jsonError, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export async function POST(request: Request) {
  try {
    const expected = process.env.BULK_JOB_DRAIN_TOKEN ?? ''
    if (!expected) {
      return jsonError(
        'BULK_JOB_DRAIN_DISABLED',
        'BULK_JOB_DRAIN_TOKEN is not configured — drain route is closed.',
        503,
      )
    }

    const provided = request.headers.get('x-testlane-bulk-job-token') ?? ''
    if (!tokensEqual(provided, expected)) {
      return jsonError('UNAUTHORIZED', 'Missing or invalid x-testlane-bulk-job-token', 401)
    }

    const result = await drainBulkJobs()
    // BUG-205: a job that gave the drain back, or a claim that took the drain's whole limit, carries on after the
    // response, as the scheduler's chain does; a job this drain re-queued after a failed attempt waits for a later one.
    if (result.continued > 0 || result.full) scheduleBulkJobDrain(result.requeuedIds)
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
