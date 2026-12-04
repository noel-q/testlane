'use client'

import { useEffect, useState } from 'react'
import { formatCount } from '../../data/bulk-cases'
import { ConfirmDialog } from '../ConfirmDialog'
import { useFresh } from '../../data/FreshProvider'
import {
  cancelMilestoneReport,
  MILESTONE_REPORT_FORMAT_INFO,
  type MilestoneReportStatus,
  type MilestoneReportView,
} from '@/lib/testlane/milestone-report-client'
import { downloadMilestoneReport, MILESTONE_REPORT_EXPIRED_MESSAGE } from './download'
import { isReportActive } from './useMilestoneReportPoll'

export const STOP_CONFIRM_MESSAGE = 'Stop generating this report? Nothing is saved.'

export const STATUS_LABEL: Record<MilestoneReportStatus, string> = {
  queued: 'Queued',
  running: 'Generating',
  succeeded: 'Ready',
  failed: 'Failed',
  cancelled: 'Stopped',
}

function elapsed(fromIso: string, toIso: string | null, now: number): string {
  const ms = Math.max(0, (toIso ? Date.parse(toIso) : now) - Date.parse(fromIso))
  const s = Math.floor(ms / 1000)
  const m = Math.floor(s / 60)
  return m > 0 ? `${m} min ${s % 60} s` : `${s} s`
}

/**
 * PRJA-4345: the dialog's progress view after Generate: results processed of total, status, elapsed time, Stop
 * (while queued or running and `canCancel`), Close (it keeps generating), Download on success, Back to options on
 * failure. The parent polls (useMilestoneReportPoll) and passes the latest view.
 */
export function MilestoneReportProgress({
  report,
  pollError,
  onChange,
  onBack,
  onClose,
}: {
  report: MilestoneReportView
  pollError: string | null
  onChange: (r: MilestoneReportView) => void
  onBack: () => void
  onClose: () => void
}) {
  const { notifyError } = useFresh()
  const [confirmStop, setConfirmStop] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const active = isReportActive(report)
  // The viewer started this report, so may cancel it: while it is active, `canCancel: false` from the server means a
  // Stop is pending (the engine says so until the runner notices), also after a reload. `stopping` covers the call.
  const showStopping = active && (stopping || !report.canCancel)

  useEffect(() => {
    if (!active) return
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [active])

  const percent = report.total > 0 ? Math.min(100, Math.round((report.processed / report.total) * 100)) : report.status === 'succeeded' ? 100 : 0

  async function stop() {
    setConfirmStop(false)
    setStopping(true)
    try {
      onChange(await cancelMilestoneReport(report.projectId, report.id))
    } catch (err) {
      notifyError(err instanceof Error && err.message ? err.message : "Couldn't stop the report.")
    } finally {
      setStopping(false)
    }
  }

  async function download() {
    setNote(null)
    try {
      const outcome = await downloadMilestoneReport(report.projectId, report.id)
      if (outcome === 'expired') setNote(MILESTONE_REPORT_EXPIRED_MESSAGE)
      else if (outcome === 'not_ready') setNote('This report is not ready yet.')
    } catch (err) {
      notifyError(`Download failed: ${err instanceof Error ? err.message : 'try again'}`)
    }
  }

  return (
    <>
      <div className="mr-progress" aria-live="polite">
        <div>
          <div className="mr-pv-title">
            {report.milestone.ref} — {report.milestone.title}
          </div>
          <div className="exd-dim">
            {MILESTONE_REPORT_FORMAT_INFO[report.format].label} · {formatCount(report.runCount)} {report.runCount === 1 ? 'run' : 'runs'} ·{' '}
            {report.fileName}
          </div>
        </div>
        <div
          className="mr-progress-bar"
          role="progressbar"
          aria-label="Report progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div style={{ width: `${percent}%` }} />
        </div>
        <div className="mr-progress-meta">
          <span>
            {formatCount(report.processed)} of {formatCount(report.total)} results
          </span>
          <span>
            <span className={`mr-status ${report.status}`}>{showStopping ? 'Stopping' : STATUS_LABEL[report.status]}</span> · {elapsed(report.createdAt, report.finishedAt, now)}
          </span>
        </div>
        {report.status === 'failed' ? (
          <div className="exd-error mr-inline-error" role="alert">
            {report.error ?? 'The report failed.'}
          </div>
        ) : null}
        {active ? <div className="exd-dim">It keeps generating if you close this; we&apos;ll notify you when it&apos;s ready.</div> : null}
        {report.status === 'succeeded' && report.expiresAt ? (
          <div className="exd-dim">Ready to download until {new Date(report.expiresAt).toLocaleString()}.</div>
        ) : null}
        {report.status === 'cancelled' ? <div className="exd-dim">Stopped. Nothing was saved.</div> : null}
        {pollError ? <div className="exd-dim">{pollError} Retrying…</div> : null}
        {note ? (
          <div className="mr-warn" role="alert">
            {note}
          </div>
        ) : null}
      </div>
      <div className="create-foot mr-progress-foot">
        {report.status === 'failed' ? (
          <button type="button" className="btn" onClick={onBack}>
            <i className="ti ti-arrow-left" style={{ fontSize: 12 }} aria-hidden /> Back to options
          </button>
        ) : null}
        {showStopping ? (
          <button type="button" className="btn btn-warn" disabled>
            <i className="ti ti-loader-2" style={{ fontSize: 12 }} aria-hidden /> Stopping…
          </button>
        ) : active && report.canCancel ? (
          <button type="button" className="btn btn-warn" onClick={() => setConfirmStop(true)}>
            <i className="ti ti-player-stop" style={{ fontSize: 12 }} aria-hidden /> Stop
          </button>
        ) : null}
        <button type="button" className="btn" onClick={onClose} title={active ? "It keeps generating; we'll notify you when it's ready." : undefined}>
          Close
        </button>
        {report.status === 'succeeded' && !report.expired ? (
          <button type="button" className="btn btn-p" onClick={() => void download()}>
            <i className="ti ti-download" style={{ fontSize: 12 }} aria-hidden /> Download
          </button>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirmStop}
        title="Stop generating?"
        message={STOP_CONFIRM_MESSAGE}
        confirmLabel="Stop"
        severity="warning"
        onConfirm={() => void stop()}
        onCancel={() => setConfirmStop(false)}
      />
    </>
  )
}
