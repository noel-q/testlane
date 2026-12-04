'use client'

import { formatCount } from '../../data/bulk-cases'
import type { MilestoneReportPreview as Preview } from '@/lib/testlane/milestone-report-client'

function formatDate(iso: string | null): string | null {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

/**
 * PRJA-4345: the dialog's right column. The outline from `POST …/preview`: the milestone header and its counts, the
 * runs with result counts before and after the filter, the totals, the sections with their columns, and the first
 * 10 result rows. `sampleHtml` is server HTML, so it only ever goes into a sandboxed iframe.
 */
export function MilestoneReportPreviewPane({
  preview,
  loading,
  error,
  onRetry,
  hasMilestone,
  hasRuns,
}: {
  preview: Preview | null
  loading: boolean
  error: string | null
  onRetry: () => void
  hasMilestone: boolean
  hasRuns: boolean
}) {
  if (!hasMilestone || !hasRuns) {
    return (
      <div className="mr-preview mr-preview-empty" aria-live="polite">
        <i className="ti ti-file-search" aria-hidden />
        <div>{hasMilestone ? 'Choose at least one test run to see a preview.' : 'Choose a milestone to see a preview.'}</div>
      </div>
    )
  }
  if (!preview && error) {
    return (
      <div className="mr-preview mr-preview-empty" role="alert">
        <i className="ti ti-alert-triangle" aria-hidden />
        <div>Couldn&apos;t build the preview: {error}</div>
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      </div>
    )
  }
  if (!preview) {
    return (
      <div className="mr-preview mr-preview-empty" aria-busy="true">
        <div className="rl-spinner" aria-hidden />
        <div className="exd-dim">Building the preview…</div>
      </div>
    )
  }

  const { milestone, summary, runs, totals, sections, capExceeded } = preview
  const start = formatDate(milestone.startAt)
  const due = formatDate(milestone.dueAt)
  const filtered = runs.some((r) => r.filteredCount !== r.resultCount)

  return (
    <div className="mr-preview" aria-busy={loading}>
      {loading ? (
        <div className="mr-preview-loading" aria-hidden>
          <div className="rl-spinner" />
        </div>
      ) : null}
      {error ? (
        <div className="mr-warn" role="alert">
          Couldn&apos;t refresh the preview: {error}{' '}
          <button type="button" className="btn btn-sm" onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : null}
      {capExceeded ? (
        <div className="mr-warn" role="alert">
          <i className="ti ti-alert-triangle" aria-hidden /> {capExceeded.message}
        </div>
      ) : null}

      <div className="mr-pv-head">
        <div className="mr-pv-title">
          {milestone.ref} — {milestone.title}
          {milestone.status === 'closed' ? <span className="mr-tag">Closed</span> : null}
        </div>
        <div className="exd-dim">
          {[start ? `Starts ${start}` : null, due ? `Due ${due}` : null].filter(Boolean).join(' · ') || 'No dates'}
        </div>
        <div className="mr-pv-stats">
          <div>
            <b>{summary.completionRate === null ? '—' : `${summary.completionRate}%`}</b>
            <span>complete</span>
          </div>
          <div>
            <b>{formatCount(summary.results.passed)}</b>
            <span>passed</span>
          </div>
          <div>
            <b>{formatCount(summary.results.failed)}</b>
            <span>failed</span>
          </div>
          <div>
            <b>{formatCount(summary.results.blocked)}</b>
            <span>blocked</span>
          </div>
          <div>
            <b>{formatCount(summary.results.skipped)}</b>
            <span>skipped</span>
          </div>
          <div>
            <b>{formatCount(summary.results.notRun)}</b>
            <span>not run</span>
          </div>
        </div>
      </div>

      <div className="mr-pv-sec">
        <div className="exd-sec-lbl">In this report</div>
        <div className="mr-pv-totals">
          <b>{formatCount(totals.results)}</b> results across <b>{formatCount(totals.cases)}</b> test cases in{' '}
          <b>{formatCount(runs.length)}</b> {runs.length === 1 ? 'run' : 'runs'}
        </div>
        <table className="crd-runs mr-pv-runs">
          <thead>
            <tr>
              <th>Run</th>
              <th>Title</th>
              <th style={{ textAlign: 'right' }}>Results</th>
              {filtered ? <th style={{ textAlign: 'right' }}>After filter</th> : null}
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id}>
                <td style={{ whiteSpace: 'nowrap' }}>{r.ref}</td>
                <td>{r.title}</td>
                <td style={{ textAlign: 'right' }}>{formatCount(r.resultCount)}</td>
                {filtered ? <td style={{ textAlign: 'right' }}>{formatCount(r.filteredCount)}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mr-pv-sec">
        <div className="exd-sec-lbl">Sections</div>
        <ol className="mr-pv-outline">
          {sections.map((s) => (
            <li key={s.key}>
              <span className="mr-pv-sec-title">{s.title}</span>
              {s.columns.length ? <span className="exd-dim"> — {s.columns.join(', ')}</span> : null}
            </li>
          ))}
        </ol>
      </div>

      <div className="mr-pv-sec">
        <div className="exd-sec-lbl">First 10 results</div>
        <iframe className="mr-pv-sample" title="Milestone report preview: first 10 results" sandbox="" srcDoc={preview.sampleHtml} />
      </div>
    </div>
  )
}
