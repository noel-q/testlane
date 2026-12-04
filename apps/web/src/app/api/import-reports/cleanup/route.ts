/**
 * POST /api/import-reports/cleanup — external-scheduler trigger for the
 * BUG-122b hybrid retention (14-day expiry AND 256 MiB stored-bytes cap,
 * oldest-first).
 *
 * Same rejected-alternative rationale as /api/mail/drain and
 * /api/bulk-jobs/drain: this app runs as a Next.js standalone server on ECS
 * with no supervised background worker, so an in-process setInterval would
 * multiply on scale-out and die on recycle. A route is observable and
 * curl-able.
 *
 * Auth — one path only: shared-secret header `x-testlane-import-report-token`
 * compared to IMPORT_REPORT_CLEANUP_TOKEN with timingSafeEqual. Do not reuse
 * MAIL_DRAIN_TOKEN or BULK_JOB_DRAIN_TOKEN.
 */
import { timingSafeEqual } from 'node:crypto'
import { cleanupImportReports } from '@testlane/db/services/import-report'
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
    const expected = process.env.IMPORT_REPORT_CLEANUP_TOKEN ?? ''
    if (!expected) {
      return jsonError(
        'IMPORT_REPORT_CLEANUP_DISABLED',
        'IMPORT_REPORT_CLEANUP_TOKEN is not configured — cleanup route is closed.',
        503,
      )
    }

    const provided = request.headers.get('x-testlane-import-report-token') ?? ''
    if (!tokensEqual(provided, expected)) {
      return jsonError('UNAUTHORIZED', 'Missing or invalid x-testlane-import-report-token', 401)
    }

    const result = await cleanupImportReports()
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
