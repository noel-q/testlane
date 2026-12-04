/**
 * POST /api/scheduler/tick — the one external-scheduler trigger for every
 * background job (WI-08, WI-09, WI-10). One EventBridge rule calls it every
 * minute; the job registry (@testlane/db/scheduler) says which jobs are due.
 *
 * Answer first, work after: the route claims the due jobs in scheduler_jobs
 * (a conditional UPDATE each, so parallel ticks never claim one job twice),
 * replies 202, and runs each claimed job in its own after() callback. The AWS
 * caller waits about 5 seconds before retrying; a bulk drain can run minutes.
 *
 * SCHEDULER_DISABLED_JOBS (comma-separated keys) holds jobs back: they are
 * reported under `disabled` and never claimed. The per-job routes
 * (/api/mail/drain, /api/bulk-jobs/drain, …) stay as manual triggers.
 *
 * Auth — one path only: shared-secret header `x-testlane-scheduler-token`
 * compared to SCHEDULER_TICK_TOKEN with timingSafeEqual. Do not reuse any
 * other route's token.
 */
import { timingSafeEqual } from 'node:crypto'
import { after } from 'next/server'
import { claimDueJobs } from '@testlane/db/scheduler'
import { handleRouteError } from '@/lib/api/errors'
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
    const expected = process.env.SCHEDULER_TICK_TOKEN ?? ''
    if (!expected) {
      return jsonError(
        'SCHEDULER_DISABLED',
        'SCHEDULER_TICK_TOKEN is not configured — scheduler tick route is closed.',
        503,
      )
    }

    const provided = request.headers.get('x-testlane-scheduler-token') ?? ''
    if (!tokensEqual(provided, expected)) {
      return jsonError('UNAUTHORIZED', 'Missing or invalid x-testlane-scheduler-token', 401)
    }

    const { claimed, notDue, disabled, leased, runners } = await claimDueJobs()
    for (const runner of runners) {
      after(runner.run)
    }
    return jsonSuccess({ claimed, notDue, disabled, leased }, 202)
  } catch (err) {
    return handleRouteError(err)
  }
}
