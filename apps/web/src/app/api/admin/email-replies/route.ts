/**
 * GET /api/admin/email-replies — list captured inbound replies (Mail Phase 4b).
 * Global admin+ only — same pattern as /api/admin/mail-settings.
 */
import { listEmailReplies } from '@testlane/db/services/reply'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const url = new URL(request.url)
    const limitRaw = url.searchParams.get('limit')
    const offsetRaw = url.searchParams.get('offset')
    const limit = limitRaw ? Number(limitRaw) : undefined
    const offset = offsetRaw ? Number(offsetRaw) : undefined

    const result = await listEmailReplies(actor.id, {
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
    })
    return jsonSuccess(result)
  } catch (err) {
    return handleRouteError(err)
  }
}
