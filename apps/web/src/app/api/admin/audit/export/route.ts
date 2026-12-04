import { z } from 'zod'
import { AUDIT_EXPORT_MAX_ROWS, exportOrgAuditLogCsv, exportOrgAuditLogRows } from '@testlane/db/services/audit'
import { loadOrgAuditEntityLabels, loadPrintHeader, pdfRowCapForActor } from '@testlane/db/services/organisation'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { auditCsvResponse } from '@/lib/api/audit-csv'
import { auditPrintResponse } from '@/lib/api/audit-print'
import { auditFiltersFromQuery, parseOrgAuditLogQuery } from '@/lib/api/schemas'

export const dynamic = 'force-dynamic'

/** WI-219: `format` (default csv) and the filter line `label` for the PDF; parsed here, not in `schemas.ts`. */
const exportFormatSchema = z.object({
  format: z.enum(['csv', 'pdf']).optional(),
  label: z.string().max(300).optional(),
})

/**
 * GET /api/admin/audit/export — every org row the filter matches (WI-26; global admin+ only), newest first; sign-ins
 * only with `includeSignIns=1`. CSV by default, capped at AUDIT_EXPORT_MAX_ROWS; `format=pdf` returns the print HTML
 * (WI-219) with the Project column, capped at the organisation's PDF export row limit, headed with the effective
 * organisation's name (and the Project filter's key). Paging params are ignored.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveSessionActor(request)
    const searchParams = new URL(request.url).searchParams
    const { format, label } = exportFormatSchema.parse({
      format: searchParams.get('format') || undefined,
      label: searchParams.get('label') ?? undefined,
    })
    const query = parseOrgAuditLogQuery(searchParams)
    const filters = auditFiltersFromQuery(query)
    if (format === 'pdf') {
      const cap = Math.min(await pdfRowCapForActor(actor.id), AUDIT_EXPORT_MAX_ROWS)
      // The gate (org admin and up, effective org) runs here, before anything else is read.
      const result = await exportOrgAuditLogRows({ actorId: actor.id, filters, projectId: query.projectId, maxRows: cap })
      const header = await loadPrintHeader(actor.id, { projectId: query.projectId })
      // As the org page labels them: user and project rows carry no server label (BUG-576).
      const labelsByEntity = await loadOrgAuditEntityLabels(actor.id)
      return await auditPrintResponse({
        actorId: actor.id,
        rows: result.rows,
        truncated: result.truncated,
        cap,
        scopeLabel: header.projectKey ? `${header.orgName} · ${header.projectKey}` : header.orgName,
        filtersText: label ?? null,
        showProject: true,
        labelsByEntity,
        header,
      })
    }
    const result = await exportOrgAuditLogCsv({ actorId: actor.id, filters, projectId: query.projectId })
    return auditCsvResponse(result, 'org')
  } catch (err) {
    return handleRouteError(err)
  }
}
