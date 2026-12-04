import { z } from 'zod'
import { AUDIT_EXPORT_MAX_ROWS, exportMyAuditLogCsv, exportMyAuditLogRows } from '@testlane/db/services/audit'
import { pdfRowCapForActor } from '@testlane/db/services/organisation'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { auditCsvResponse } from '@/lib/api/audit-csv'
import { auditPrintResponse } from '@/lib/api/audit-print'
import { auditFiltersFromQuery, parseMyAuditLogQuery } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

/** WI-219: `format` (default csv) and the filter line `label` for the PDF; parsed here, not in `schemas.ts`. */
const exportFormatSchema = z.object({
  format: z.enum(['csv', 'pdf']).optional(),
  label: z.string().max(300).optional(),
})

/**
 * GET /api/me/audit/export — the caller's own history matching the filter (NEW-12); sign-ins only with
 * `includeSignIns=1`. CSV by default; `format=pdf` returns the print HTML (WI-219, "My history", with the Project
 * column since its rows span projects), capped at the organisation's PDF export row limit.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const searchParams = new URL(request.url).searchParams
    const { format, label } = exportFormatSchema.parse({
      format: searchParams.get('format') || undefined,
      label: searchParams.get('label') ?? undefined,
    })
    const query = parseMyAuditLogQuery(searchParams)
    const filters = auditFiltersFromQuery(query)
    if (format === 'pdf') {
      const cap = Math.min(await pdfRowCapForActor(actor.id), AUDIT_EXPORT_MAX_ROWS)
      const result = await exportMyAuditLogRows({ actorId: actor.id, filters, maxRows: cap })
      return await auditPrintResponse({
        actorId: actor.id,
        rows: result.rows,
        truncated: result.truncated,
        cap,
        scopeLabel: 'My history',
        filtersText: label ?? null,
        showProject: true,
      })
    }
    const result = await exportMyAuditLogCsv({ actorId: actor.id, filters })
    return auditCsvResponse(result, 'me')
  } catch (err) {
    return handleRouteError(err)
  }
}
