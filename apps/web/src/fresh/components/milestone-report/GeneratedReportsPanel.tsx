'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { formatCount } from '../../data/bulk-cases'
import { formatBytes } from '../../data/export-utils'
import { useFresh } from '../../data/FreshProvider'
import { useMe } from '../../hooks/useMe'
import { ConfirmDialog } from '../ConfirmDialog'
import {
  cancelMilestoneReport,
  listMilestoneReports,
  MILESTONE_REPORT_FORMAT_INFO,
  MilestoneReportApiError,
  type MilestoneReportView,
} from '@/lib/testlane/milestone-report-client'
import { downloadMilestoneReport, MILESTONE_REPORT_EXPIRED_MESSAGE } from './download'
import { STATUS_LABEL, STOP_CONFIRM_MESSAGE } from './MilestoneReportProgress'
import { isReportActive } from './useMilestoneReportPoll'

export const GENERATED_POLL_MS = 5000

function when(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * PRJA-4345: Reports › Generated. Every milestone report in the project, newest first, 50 at a time with Load more.
 * Polls every 5 s (the list, never each row) only while a listed report is queued or running and the tab is visible.
 * Fetched on open; never kept in client state (§1).
 */
export function GeneratedReportsPanel({ projectId }: { projectId: string }) {
  const { notifyError } = useFresh()
  const { me } = useMe()
  const [items, setItems] = useState<MilestoneReportView[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stopTarget, setStopTarget] = useState<MilestoneReportView | null>(null)
  const [expiredIds, setExpiredIds] = useState<Set<string>>(() => new Set())
  /** Cancel calls in flight: their Stop is disabled until the server answers. */
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set())
  const [note, setNote] = useState<string | null>(null)
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible')
  const pagesRef = useRef(1)

  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onChange)
    return () => document.removeEventListener('visibilitychange', onChange)
  }, [])

  /** Re-reads the pages loaded so far (first page, then as many more as were loaded). */
  const refresh = useCallback(async () => {
    const all: MilestoneReportView[] = []
    let next: string | null = null
    for (let i = 0; i < pagesRef.current; i++) {
      const page = await listMilestoneReports(projectId, { cursor: next, limit: 50 })
      all.push(...page.items)
      next = page.nextCursor
      if (!next) break
    }
    setItems(all)
    setCursor(next)
    setError(null)
  }, [projectId])

  useEffect(() => {
    let live = true
    pagesRef.current = 1
    setLoading(true)
    setItems([])
    refresh()
      .catch((err: unknown) => {
        if (live) setError(err instanceof Error && err.message ? err.message : "Couldn't load the generated reports.")
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [refresh])

  const anyActive = items.some(isReportActive)
  useEffect(() => {
    if (!anyActive || !visible) return
    const t = window.setTimeout(() => {
      refresh().catch(() => {
        // Keep the rows; the next tick tries again.
        setItems((prev) => [...prev])
      })
    }, GENERATED_POLL_MS)
    return () => window.clearTimeout(t)
  }, [anyActive, visible, items, refresh])

  async function loadMore() {
    if (!cursor) return
    setLoadingMore(true)
    try {
      const page = await listMilestoneReports(projectId, { cursor, limit: 50 })
      pagesRef.current += 1
      setItems((prev) => [...prev, ...page.items.filter((r) => !prev.some((p) => p.id === r.id))])
      setCursor(page.nextCursor)
    } catch (err) {
      notifyError(err instanceof Error && err.message ? err.message : "Couldn't load more reports.")
    } finally {
      setLoadingMore(false)
    }
  }

  async function stop(r: MilestoneReportView) {
    setStopTarget(null)
    if (cancellingIds.has(r.id)) return
    setCancellingIds((prev) => new Set(prev).add(r.id))
    try {
      const next = await cancelMilestoneReport(projectId, r.id)
      setItems((prev) => prev.map((p) => (p.id === next.id ? next : p)))
    } catch (err) {
      notifyError(err instanceof Error && err.message ? err.message : "Couldn't stop the report.")
    } finally {
      setCancellingIds((prev) => {
        const next = new Set(prev)
        next.delete(r.id)
        return next
      })
    }
  }

  async function download(r: MilestoneReportView) {
    setNote(null)
    try {
      const outcome = await downloadMilestoneReport(projectId, r.id)
      if (outcome === 'expired') {
        setExpiredIds((prev) => new Set(prev).add(r.id))
        setNote(MILESTONE_REPORT_EXPIRED_MESSAGE)
      }
    } catch (err) {
      if (err instanceof MilestoneReportApiError && err.status === 410) {
        setExpiredIds((prev) => new Set(prev).add(r.id))
        setNote(MILESTONE_REPORT_EXPIRED_MESSAGE)
        return
      }
      notifyError(`Download failed: ${err instanceof Error ? err.message : 'try again'}`)
    }
  }

  return (
    <div className="rp-main">
      <div className="panel" style={{ flexShrink: 0 }}>
        <div className="pnl-hd">
          <i className="ti ti-flag" style={{ fontSize: 13, color: 'var(--accent)' }} />
          <span className="pnl-ttl">Generated</span>
          <span className="pnl-ct">{items.length}</span>
          <span style={{ fontSize: 10, color: 'var(--text3)', marginLeft: 'auto' }}>
            Milestone reports in this project. A file can be downloaded for 7 days after it is ready.
          </span>
        </div>
        {note ? (
          <div className="mr-warn" role="alert" style={{ margin: '8px 12px' }}>
            {note}
          </div>
        ) : null}
        {loading ? (
          <div className="rp-tbl-empty">Loading generated reports…</div>
        ) : error ? (
          <div className="rp-tbl-empty" role="alert">
            {error}
          </div>
        ) : items.length === 0 ? (
          <div className="rp-tbl-empty">No milestone reports yet. Use Milestone report… above to generate one.</div>
        ) : (
          <div className="rp-tbl-scroll" style={{ maxHeight: 'none' }}>
            <table className="mr-gen-table">
              <thead>
                <tr>
                  <th>Milestone</th>
                  <th>Format</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Results</th>
                  <th style={{ textAlign: 'right' }}>Size</th>
                  <th>Created by</th>
                  <th>Created</th>
                  <th>Expires</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {items.map((r) => {
                  const expired = r.expired || expiredIds.has(r.id)
                  const active = isReportActive(r)
                  // The engine lets the author, an org Administrator or a Super Admin cancel. For them, an active report
                  // with `canCancel: false` has a Stop pending (also after a reload); others simply have no Stop.
                  const mayCancel = !!me && (r.createdBy.id === me.id || me.roleLevel <= 1)
                  const stopping = active && (cancellingIds.has(r.id) || (mayCancel && !r.canCancel))
                  const percent = r.total > 0 ? Math.min(100, Math.round((r.processed / r.total) * 100)) : 0
                  return (
                    <tr key={r.id} data-report-id={r.id}>
                      <td>
                        {r.milestone.ref} — {r.milestone.title}
                      </td>
                      <td>{MILESTONE_REPORT_FORMAT_INFO[r.format].label}</td>
                      <td>
                        <span className={`mr-status ${r.status}`}>
                          {expired && r.status === 'succeeded' ? 'Expired' : stopping ? 'Stopping' : STATUS_LABEL[r.status]}
                        </span>
                        {active ? (
                          <>
                            <div className="mr-progress-bar thin" role="progressbar" aria-label={`${r.milestone.ref} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                              <div style={{ width: `${percent}%` }} />
                            </div>
                            <div className="exd-dim">
                              {formatCount(r.processed)} of {formatCount(r.total)}
                            </div>
                          </>
                        ) : null}
                        {r.status === 'failed' && r.error ? <div className="exd-dim">{r.error}</div> : null}
                      </td>
                      <td style={{ textAlign: 'right' }}>{formatCount(r.total)}</td>
                      <td style={{ textAlign: 'right' }}>{r.byteSize !== null ? formatBytes(r.byteSize) : '—'}</td>
                      <td>{r.createdBy.name}</td>
                      <td>{when(r.createdAt)}</td>
                      <td>{expired ? 'Expired' : when(r.expiresAt)}</td>
                      <td>
                        <div className="mr-gen-actions">
                          {r.status === 'succeeded' && !expired ? (
                            <button type="button" className="btn btn-sm" onClick={() => void download(r)}>
                              <i className="ti ti-download" style={{ fontSize: 12 }} aria-hidden /> Download
                            </button>
                          ) : null}
                          {stopping ? (
                            <button type="button" className="btn btn-sm btn-warn" disabled>
                              <i className="ti ti-loader-2" style={{ fontSize: 12 }} aria-hidden /> Stopping…
                            </button>
                          ) : active && r.canCancel ? (
                            <button type="button" className="btn btn-sm btn-warn" onClick={() => setStopTarget(r)}>
                              <i className="ti ti-player-stop" style={{ fontSize: 12 }} aria-hidden /> Stop
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {cursor ? (
              <div style={{ display: 'flex', justifyContent: 'center', padding: 10 }}>
                <button type="button" className="btn" disabled={loadingMore} onClick={() => void loadMore()}>
                  {loadingMore ? 'Loading…' : 'Load more'}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>
      <ConfirmDialog
        open={stopTarget !== null}
        title="Stop generating?"
        message={STOP_CONFIRM_MESSAGE}
        confirmLabel="Stop"
        severity="warning"
        onConfirm={() => stopTarget && void stop(stopTarget)}
        onCancel={() => setStopTarget(null)}
      />
    </div>
  )
}
