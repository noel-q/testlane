import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

export interface ImportHistoryRow {
  id: string
  importSessionId: string
  projectId: string
  projectName: string | null
  projectKey: string | null
  actorId: string | null
  actorName: string | null
  jobId: string | null
  outcome: 'success' | 'completed_with_warnings' | 'partial' | 'failed'
  createdCount: number
  /** Rows with at least one error (BUG-349: a row of warnings only isn't counted). */
  errorRowCount: number
  /** The import's warnings (BUG-349). */
  warningCount: number
  /** Cases a re-run updated (BUG-349); 0 for a CSV import. */
  updatedCount: number
  rawErrorCount: number
  folderCount: number
  totalSteps: number
  fallbackRowCount: number
  sourceRowCount: number | null
  reportBytes: number
  createdAt: string
}

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

/** WI-122: one page of Import History; `total` and `totalCapped` only when the page asked for them. */
export interface ImportHistoryPage {
  reports: ImportHistoryRow[]
  total?: number | null
  totalCapped?: boolean
}

export async function fetchImportHistory(
  limit = 50,
  before?: string,
  beforeId?: string,
  includeTotal = false,
): Promise<ImportHistoryPage> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (before) params.set('before', before)
  if (beforeId) params.set('beforeId', beforeId)
  if (includeTotal) params.set('includeTotal', '1')
  const res = await testlaneFetch(`/api/admin/import-history?${params.toString()}`, {
    method: 'GET',
  })
  return parseResponse<ImportHistoryPage>(res)
}

export async function downloadImportHistoryReport(reportId: string): Promise<void> {
  const res = await testlaneFetch(`/api/admin/import-history/${reportId}/report`, {
    method: 'GET',
  })
  if (!res.ok) {
    let message = res.statusText
    try {
      const json = (await res.json()) as ApiErrorBody
      if ('error' in json) message = json.error.message
    } catch {
      // not JSON
    }
    throw new TestlaneApiError('REPORT_NOT_FOUND', message)
  }
  const disposition = res.headers.get('Content-Disposition') ?? ''
  const match = /filename="([^"]+)"/.exec(disposition)
  const fileName = match?.[1] ?? 'import-report.csv'
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  URL.revokeObjectURL(url)
}
