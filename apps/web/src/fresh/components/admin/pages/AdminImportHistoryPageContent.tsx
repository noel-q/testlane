'use client'

import { useEffect, useState } from 'react'
import { AdminPageShell } from '../AdminPageShell'
import { formatAuditTimestamp, formatAuditTimestampTitle } from '@/fresh/data/format-timestamp'
import { AdminTable, AdminToolbar } from '../admin-ui'
import { ListPager } from '../../ListPager'
import { useKeysetPages } from '../../../hooks/useKeysetPages'
import {
  fetchImportHistory,
  downloadImportHistoryReport,
  type ImportHistoryRow,
} from '@/lib/testlane/import-history-client'

function outcomeLabel(outcome: ImportHistoryRow['outcome']): string {
  if (outcome === 'success') return 'Success'
  if (outcome === 'completed_with_warnings') return 'Completed with warnings'
  if (outcome === 'partial') return 'Partial'
  return 'Failed'
}

/** WI-122: Import History pages like Test Cases, on the server (keyset `(createdAt, id)`, total from page 1). */
export function AdminImportHistoryPageContent() {
  const [rows, setRows] = useState<ImportHistoryRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  /** Refresh reloads the current page (with the total on page 1). */
  const [refreshTick, setRefreshTick] = useState(0)
  const pager = useKeysetPages<{ createdAt: string; id: string }>('import-history')
  const { cursor, pageSize, includeTotal, fetchKey, applyPage } = pager

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    void fetchImportHistory(pageSize, cursor?.createdAt, cursor?.id, includeTotal)
      .then((page) => {
        if (cancelled) return
        setRows(page.reports)
        applyPage(page.reports.length, includeTotal ? { total: page.total ?? null, totalCapped: page.totalCapped } : undefined)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : 'Unable to load import history.')
        setRows([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // fetchKey covers the page, size and cursor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchKey, refreshTick])

  function goNext() {
    const last = rows[rows.length - 1]
    if (last) pager.goNext({ createdAt: last.createdAt, id: last.id })
  }

  async function handleDownload(row: ImportHistoryRow) {
    setDownloadingId(row.id)
    try {
      await downloadImportHistoryReport(row.id)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to download that report.')
    } finally {
      setDownloadingId(null)
    }
  }

  return (
    <AdminPageShell title="Import History">
      <AdminToolbar
        left={
          <button type="button" className="btn admin-btn-fit" onClick={() => setRefreshTick((n) => n + 1)} disabled={loading}>
            Refresh
          </button>
        }
      />

      {error ? <div className="admin-error" style={{ marginBottom: 12 }}>{error}</div> : null}

      <AdminTable>
        <thead>
          <tr>
            <th>Timestamp</th>
            <th>Project</th>
            <th>By user</th>
            <th>Outcome</th>
            <th>Cases created</th>
            <th>Cases updated</th>
            <th>Need attention</th>
            <th>Warnings</th>
            <th>Report</th>
          </tr>
        </thead>
        <tbody>
          {loading && rows.length === 0 ? (
            <tr><td colSpan={9}>Loading import history…</td></tr>
          ) : null}
          {!loading && rows.length === 0 && !error ? (
            <tr><td colSpan={9}>No imports recorded yet.</td></tr>
          ) : null}
          {rows.map((row) => (
            <tr key={row.id}>
              <td title={formatAuditTimestampTitle(row.createdAt)}>
                {formatAuditTimestamp(row.createdAt)}
              </td>
              <td>{row.projectName ?? row.projectKey ?? row.projectId}</td>
              <td>{row.actorName ?? 'System'}</td>
              <td>{outcomeLabel(row.outcome)}</td>
              <td>{row.createdCount.toLocaleString()}</td>
              <td>{row.updatedCount.toLocaleString()}</td>
              <td>{row.errorRowCount.toLocaleString()}</td>
              <td>{row.warningCount.toLocaleString()}</td>
              <td>
                <button
                  type="button"
                  className="btn admin-btn-fit"
                  onClick={() => void handleDownload(row)}
                  disabled={downloadingId === row.id}
                >
                  {downloadingId === row.id ? 'Downloading…' : 'Download'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </AdminTable>
      <ListPager
        page={pager.page}
        pageSize={pageSize}
        rowCount={rows.length}
        total={pager.total}
        totalCapped={pager.totalCapped}
        hasNext={pager.hasNext}
        loading={loading}
        onPage={(page) => (page > pager.page ? goNext() : pager.goPrev())}
        onPageSize={pager.setPageSize}
      />
    </AdminPageShell>
  )
}
