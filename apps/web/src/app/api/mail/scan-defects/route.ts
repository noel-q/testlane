/**
 * POST /api/mail/scan-defects — external-scheduler trigger for defect-intake
 * IMAP poll (Mail Phase 4c).
 *
 * Auth matches /api/mail/scan-bounces and /api/mail/scan-replies: shared-secret
 * header `x-testlane-mail-token` compared to MAIL_DEFECT_SCAN_TOKEN with
 * timingSafeEqual. Reuses the bounce IMAP mailbox (MAIL_BOUNCE_IMAP_*). Do not
 * reuse MAIL_DRAIN_TOKEN, MAIL_BOUNCE_SCAN_TOKEN, or MAIL_REPLY_SCAN_TOKEN.
 */
import { timingSafeEqual } from 'node:crypto'
import { scanDefectIntake } from '@testlane/db/services/defect-intake'
import {
  BounceConfigError,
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
    const expected = process.env.MAIL_DEFECT_SCAN_TOKEN ?? ''
    if (!expected.trim()) {
      return jsonError(
        'MAIL_DEFECT_SCAN_DISABLED',
        'MAIL_DEFECT_SCAN_TOKEN is not configured — defect intake scan route is closed.',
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
          `Bounce/defect IMAP config invalid: ${err.missing.join(', ')}`,
          503,
        )
      }
      throw err
    }

    if (!imapConfig) {
      return jsonError(
        'MAIL_BOUNCE_IMAP_DISABLED',
        'Bounce IMAP is not configured (MAIL_BOUNCE_IMAP_HOST/USER/PASSWORD) — defect intake scan route is closed.',
        503,
      )
    }

    const result = await scanDefectIntake(imapConfig)
    return jsonSuccess({
      scanned: result.scanned,
      created: result.created,
      rejected: result.rejected,
      held: result.held,
      skippedDsn: result.skippedDsn,
      skippedReply: result.skippedReply,
      skippedOther: result.skippedOther,
      errors: result.errors,
    })
  } catch (err) {
    return handleRouteError(err)
  }
}
