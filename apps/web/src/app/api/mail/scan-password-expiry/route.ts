/**
 * POST /api/mail/scan-password-expiry — external-scheduler trigger for
 * password-expiry warning emails (MAIL-3 Part D).
 *
 * Auth matches /api/mail/drain: shared-secret header `x-testlane-mail-token`
 * compared to MAIL_DRAIN_TOKEN with timingSafeEqual. No session path.
 */
import { timingSafeEqual } from 'node:crypto'
import { scanPasswordExpiryWarnings } from '@testlane/db/services/password-expiry'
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
        'MAIL_DRAIN_TOKEN is not configured — password-expiry scan route is closed.',
        503,
      )
    }

    const provided = request.headers.get('x-testlane-mail-token') ?? ''
    if (!tokensEqual(provided, expected)) {
      return jsonError('UNAUTHORIZED', 'Missing or invalid x-testlane-mail-token', 401)
    }

    const result = await scanPasswordExpiryWarnings()
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
