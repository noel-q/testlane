import { z } from 'zod'
import { PDF_ROW_CAP_MAX } from '@testlane/db/export/pdf-row-cap'
import { loadPrintHeader, pdfRowCapForActor } from '@testlane/db/services/organisation'
import { renderTablePrint } from '@testlane/db/services/table-print'
import { assertGlobalAdmin } from '@testlane/db/services/user'
import { requireCookieSession, resolveSessionActor } from '@/lib/api/session'
import { handleBulkRouteError } from '@/lib/api/errors'
import { readJsonWithLimit } from '@/lib/api/read-json-limited'

export const dynamic = 'force-dynamic'

const USERS_PRINT_SESSION_MESSAGE = 'User lists can only be printed from a signed-in browser session, not with an API token.'

/** The Users CSV's six columns, in its order (D5); fixed here, never taken from the request. */
const USERS_PRINT_HEADERS = ['Name', 'Email', 'Role', 'Status', 'Last login', 'Project access']

/** Parsed here, not in `lib/api/schemas.ts`. The rows are the page's filtered rows as the six CSV strings. */
const usersPrintBodySchema = z.object({
  filtersText: z.string().max(300),
  rows: z.array(z.array(z.string().max(2000)).length(6)).max(PDF_ROW_CAP_MAX + 1),
})

/**
 * POST /api/admin/users/print — `{ filtersText, rows }` (WI-219): Admin › Users' filtered rows as the list print
 * document (landscape, header only), up to the organisation's PDF export row limit, in the order sent. Org admin and
 * up (`assertGlobalAdmin`, the gate on `GET /api/users` that fills the page), browser session only. It reads no user
 * data: it only renders what it is sent, headed with the effective organisation's name, so it can't widen what the
 * caller can already see. Body at most 4 MB (413 past it).
 */
export async function POST(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    requireCookieSession(actor, USERS_PRINT_SESSION_MESSAGE)
    await assertGlobalAdmin(actor.id)
    const body = usersPrintBodySchema.parse(await readJsonWithLimit(request, 4 * 1024 * 1024))
    const cap = await pdfRowCapForActor(actor.id)
    const header = await loadPrintHeader(actor.id)
    const kept = body.rows.slice(0, cap)
    const html = renderTablePrint({
      orgName: header.orgName,
      title: 'Users',
      kind: 'User list',
      scopeLabel: header.orgName,
      filtersText: body.filtersText,
      generatedAt: new Date(),
      generatedBy: header.actorName,
      headers: USERS_PRINT_HEADERS,
      rows: kept,
      orientation: 'landscape',
      cover: false,
      note:
        body.rows.length > cap
          ? `This PDF holds the first ${cap.toLocaleString('en-US')} users. More match this filter: narrow the filter, or export CSV.`
          : null,
      totalLabel: `${kept.length.toLocaleString('en-US')} ${kept.length === 1 ? 'user' : 'users'}${body.rows.length > cap ? ' (more match)' : ''}`,
    })
    return new Response(html, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    })
  } catch (err) {
    // A body over 4 MB is 413 PAYLOAD_TOO_LARGE (the bulk routes' mapper); everything else as handleRouteError.
    return handleBulkRouteError(err)
  }
}
