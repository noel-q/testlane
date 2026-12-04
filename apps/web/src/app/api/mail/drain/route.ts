/**
 * POST /api/mail/drain — external-scheduler trigger for the email outbox.
 *
 * Decision: an in-process setInterval was rejected. The app runs as a Next.js
 * standalone server on ECS with no supervised background worker; an interval
 * would run once per task and multiply silently on every scale-out, die
 * invisibly when a task recycles, and be untriggerable when someone needs to
 * force a send. A route is observable (status code, structured response, logs),
 * manually invocable with curl — which matters on the first send to a real
 * testlane from production — and matches the scheduled-runs fire pattern. The
 * atomic claim in EmailService.drainOutbox means a double-firing scheduler
 * cannot double-send, so the trigger does not need to be exactly-once.
 *
 * Auth — one path only: shared-secret header `x-testlane-mail-token` compared to
 * MAIL_DRAIN_TOKEN with timingSafeEqual. No session path, no x-testlane-user-id,
 * no global-admin alternative.
 */
import { timingSafeEqual } from 'node:crypto'
import { drainOutbox } from '@testlane/db/services/email'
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
    const expected = process.env.MAIL_DRAIN_TOKEN ?? ''
    if (!expected) {
      return jsonError(
        'MAIL_DRAIN_DISABLED',
        'MAIL_DRAIN_TOKEN is not configured — drain route is closed.',
        503,
      )
    }

    const provided = request.headers.get('x-testlane-mail-token') ?? ''
    if (!tokensEqual(provided, expected)) {
      return jsonError('UNAUTHORIZED', 'Missing or invalid x-testlane-mail-token', 401)
    }

    const result = await drainOutbox()
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
