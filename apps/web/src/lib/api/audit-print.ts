/**
 * The Audit Trail PDF (WI-219, PDF export alongside CSV): the rows an export route already read through its
 * service gate, as the shared list print document (landscape, header only), in the screen's columns. Never old or
 * new values (D5). The browser prints it (Save as PDF); no server PDF file (WI-183 stays parked).
 */

import type { AuditLogRow } from '@testlane/db/services/audit'
import { loadPrintHeader } from '@testlane/db/services/organisation'
import { renderTablePrint } from '@testlane/db/services/table-print'
import { actionLabel, auditEntityText, entityTypeLabel, type AuditRenderOptions, type RealAuditEntry } from '@/lib/testlane/audit-labels'
import { AUDIT_TRUNCATED_HEADER } from './audit-csv'

/** The audit CSV's own cap, named in the truncation note. */
const CSV_LIMIT_TEXT = '10,000'

function auditPrintCells(row: AuditLogRow, showProject: boolean, options?: AuditRenderOptions): string[] {
  const entry: RealAuditEntry = { ...row, createdAt: row.createdAt.toISOString() }
  const when = entry.createdAt.slice(0, 19).replace('T', ' ')
  const actor =
    row.actorId === null ? 'System' : `${row.actorName ?? 'Unknown user'}${row.actorIsActive === false ? ' (deactivated)' : ''}`
  const cells = [when, actor, actionLabel(entry), entityTypeLabel(entry.entityType)]
  if (showProject) cells.push(row.projectKey ?? '')
  cells.push(auditEntityText(entry, options))
  return cells
}

export async function auditPrintResponse(input: {
  actorId: string
  rows: AuditLogRow[]
  truncated: boolean
  cap: number
  /** What the list covers: the project's name, `My history`, the organisation's name (and project key). */
  scopeLabel: string
  /** The filter line as the screen shows it (the client's `label`); escaped and cut by the print helper. */
  filtersText: string | null
  showProject: boolean
  /** The page's labels for rows the server doesn't label (the org page's users and projects). */
  labelsByEntity?: AuditRenderOptions['labelsByEntity']
  /** The print header when the route already loaded it (the org route does, for the Project filter's key). */
  header?: { orgName: string; actorName: string }
}): Promise<Response> {
  const header = input.header ?? (await loadPrintHeader(input.actorId))
  const headers = ['When (UTC)', 'Actor', 'Action', 'Entity type', ...(input.showProject ? ['Project'] : []), 'Entity']
  const html = renderTablePrint({
    orgName: header.orgName,
    title: 'Audit Trail',
    kind: 'Audit Trail',
    scopeLabel: input.scopeLabel,
    filtersText: input.filtersText,
    generatedAt: new Date(),
    generatedBy: header.actorName,
    headers,
    rows: input.rows.map((row) => auditPrintCells(row, input.showProject, input.labelsByEntity ? { labelsByEntity: input.labelsByEntity } : undefined)),
    noWrapColumns: [0],
    orientation: 'landscape',
    cover: false,
    note: input.truncated
      ? `This PDF holds the newest ${input.cap.toLocaleString('en-US')} events. More match this filter: narrow the filter, or export CSV for up to ${CSV_LIMIT_TEXT}.`
      : null,
    totalLabel: `${input.rows.length.toLocaleString('en-US')} ${input.rows.length === 1 ? 'event' : 'events'}${input.truncated ? ' (more match)' : ''}`,
  })
  const responseHeaders: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  }
  if (input.truncated) responseHeaders[AUDIT_TRUNCATED_HEADER] = '1'
  return new Response(html, { status: 200, headers: responseHeaders })
}
