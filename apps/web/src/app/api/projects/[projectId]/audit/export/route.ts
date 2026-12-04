import { z } from 'zod'
import { AUDIT_EXPORT_MAX_ROWS, exportAuditLogCsv, exportAuditLogRows } from '@testlane/db/services/audit'
import { pdfRowCapForActor } from '@testlane/db/services/organisation'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { auditCsvResponse } from '@/lib/api/audit-csv'
import { auditPrintResponse } from '@/lib/api/audit-print'
import { auditFiltersFromQuery, parseAuditLogQuery } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

/** WI-219: `format` (default csv) and the filter line `label` for the PDF; parsed here, not in `schemas.ts`. */
const exportFormatSchema = z.object({
  format: z.enum(['csv', 'pdf']).optional(),
  label: z.string().max(300).optional(),
})

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * GET /api/projects/:projectId/audit/export — every row the filter matches (NEW-12), newest first. CSV (default),
 * capped at AUDIT_EXPORT_MAX_ROWS; `format=pdf` returns the print HTML (WI-219), capped at the organisation's PDF
 * export row limit, with `label` as its filter line. Same gate for both. Paging params are ignored.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const searchParams = new URL(request.url).searchParams
    const { format, label } = exportFormatSchema.parse({
      format: searchParams.get('format') || undefined,
      label: searchParams.get('label') ?? undefined,
    })
    const query = parseAuditLogQuery(searchParams)
    const filters = auditFiltersFromQuery(query)
    if (format === 'pdf') {
      const cap = Math.min(await pdfRowCapForActor(actor.id), AUDIT_EXPORT_MAX_ROWS)
      const result = await exportAuditLogRows({ actorId: actor.id, projectId, filters, maxRows: cap })
      return await auditPrintResponse({
        actorId: actor.id,
        rows: result.rows,
        truncated: result.truncated,
        cap,
        scopeLabel: result.projectName ?? (result.projectSlug ? result.projectSlug.toUpperCase() : 'Project'),
        filtersText: label ?? null,
        showProject: false,
      })
    }
    const result = await exportAuditLogCsv({ actorId: actor.id, projectId, filters })
    return auditCsvResponse(result, result.projectSlug ? result.projectSlug.toUpperCase() : 'project')
  } catch (err) {
    return handleRouteError(err)
  }
}
