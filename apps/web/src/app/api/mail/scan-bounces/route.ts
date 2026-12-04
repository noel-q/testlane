/**
 * POST /api/mail/scan-bounces — external-scheduler trigger for bounce IMAP poll
 * (Mail Phase 4a).
 *
 * Auth matches /api/mail/drain: shared-secret header `x-testlane-mail-token`
 * compared to MAIL_BOUNCE_SCAN_TOKEN with timingSafeEqual. No session path.
 * Do not reuse MAIL_DRAIN_TOKEN — different trust boundary.
 *
 * Response is counts only — no addresses, bodies, or Message-IDs.
 */
import { timingSafeEqual } from 'node:crypto'
import { scanBounces } from '@testlane/db/services/bounce'
import {
  BounceConfigError,
  isBounceScanTokenConfigured,
  loadBounceImapConfig,
} from '@testlane/db/mail/bounce-config'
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
    const expected = process.env.MAIL_BOUNCE_SCAN_TOKEN ?? ''
    if (!expected || !isBounceScanTokenConfigured()) {
      return jsonError(
        'MAIL_BOUNCE_SCAN_DISABLED',
        'MAIL_BOUNCE_SCAN_TOKEN is not configured — bounce scan route is closed.',
        503,
      )
    }

    const provided = request.headers.get('x-testlane-mail-token') ?? ''
    if (!tokensEqual(provided, expected)) {
      return jsonError('UNAUTHORIZED', 'Missing or invalid x-testlane-mail-token', 401)
    }

    let imapConfig
    try {
      imapConfig = loadBounceImapConfig()
    } catch (err) {
      if (err instanceof BounceConfigError) {
        return jsonError(
          'MAIL_BOUNCE_IMAP_INVALID',
          `Bounce IMAP config invalid: ${err.missing.join(', ')}`,
          503,
        )
      }
      throw err
    }

    if (!imapConfig) {
      return jsonError(
        'MAIL_BOUNCE_IMAP_DISABLED',
        'Bounce IMAP is not configured (MAIL_BOUNCE_IMAP_HOST/USER/PASSWORD) — scan route is closed.',
        503,
      )
    }

    const result = await scanBounces(imapConfig)
    return jsonSuccess({
      scanned: result.scanned,
      hardBounces: result.hardBounces,
      complaints: result.complaints,
      softBounces: result.softBounces,
      unmatched: result.unmatched,
      skipped: result.skipped,
      errors: result.errors,
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
