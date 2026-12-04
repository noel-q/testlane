/** Shared Response builder for the Audit Trail CSV export routes (NEW-12; the org export, WI-26). */

export const AUDIT_TRUNCATED_HEADER = 'X-Testlane-Audit-Truncated'

export function auditCsvResponse(result: { csv: string; truncated: boolean }, stem: string): Response {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const headers: Record<string, string> = {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="audit-trail-${stem}-${date}.csv"`,
    'Cache-Control': 'no-store',
  }
  if (result.truncated) headers[AUDIT_TRUNCATED_HEADER] = '1'
  return new Response(result.csv, { status: 200, headers })
}
