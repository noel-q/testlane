'use client'

import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { BULK_JOB_TYPE_LABELS } from '@testlane/db/bulk-jobs/labels'
import { AdminPageShell } from '../AdminPageShell'
import { formatAuditTimestamp, formatAuditTimestampTitle } from '@/fresh/data/format-timestamp'
import { AdminTable, AdminToolbar } from '../admin-ui'
import { ListPager } from '../../ListPager'
import { useKeysetPages } from '../../../hooks/useKeysetPages'
import {
  fetchAdminBulkJobs,
  type BulkJobListItem,
  type BulkJobListState,
  type BulkJobStatus,
} from '@/lib/testlane/bulk-job-client'
import { fetchRealProjects, type RealProject } from '@/lib/testlane/project-client'
import { projectPath } from '@/fresh/lib/project-routes'
import { OPEN_FOLDER_HANDOFF_KEY } from '@/fresh/hooks/useFreshUI'

const ACTIVE_REFRESH_MS = 5_000

type StateFilter = 'all' | 'active' | 'finished' | 'failed'

const STATUS_LABEL: Record<BulkJobStatus, string> = {
  queued: 'Queued',
  running: 'Processing',
  succeeded: 'Completed',
  failed: 'Failed',
}

function firstLine(text: string | null): string {
  return (text ?? '').split('\n')[0]?.trim() ?? ''
}

/** BUG-231: a finished copy, move or rollback job links to its result, as the bell's Background Jobs tab does. */
function ResultLink({ job }: { job: BulkJobListItem }) {
  if (job.status !== 'succeeded' || !job.resultProjectKey) return null
  const projectKey = job.resultProjectKey
  const folderId = job.resultFolderId
  return (
    <a
      className="admin-link admin-bj-ref"
      href={projectPath(projectKey, 'cases')}
      onClick={(event) => {
        event.stopPropagation()
        if (!folderId) return
        try {
          window.sessionStorage.setItem(OPEN_FOLDER_HANDOFF_KEY, JSON.stringify({ folderId, projectKey }))
        } catch {
          // Without storage the link still opens Test Cases.
        }
      }}
    >
      {folderId ? 'Open folder' : 'Open Test Cases'}
    </a>
  )
}

function duration(job: BulkJobListItem): string {
  if (!job.startedAt) return '—'
  const end = job.finishedAt ? new Date(job.finishedAt).getTime() : Date.now()
  const secs = Math.max(0, Math.round((end - new Date(job.startedAt).getTime()) / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m ${secs % 60}s`
  return `${Math.floor(mins / 60)}h ${mins % 60}m`
}

function filterQuery(projectId: string, state: StateFilter, jobType: string) {
  return {
    projectId: projectId || null,
    state: (state === 'failed' ? 'all' : state) as BulkJobListState,
    status: state === 'failed' ? ('failed' as const) : null,
    jobType: jobType || null,
  }
}

/**
 * F12: every background job in the organisation, for org admins (read-only). WI-122: pages like Test Cases,
 * on the server (keyset on the job id, the filtered total from page 1).
 */
export function AdminBackgroundJobsPageContent() {
  const [rows, setRows] = useState<BulkJobListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [projects, setProjects] = useState<RealProject[]>([])
  const [projectId, setProjectId] = useState('')
  const [state, setState] = useState<StateFilter>('all')
  const [jobType, setJobType] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  // Drop responses that a newer request (filter, page or refresh) has overtaken.
  const seq = useRef(0)
  // A filter change goes back to page 1 in the same render.
  const pager = useKeysetPages<string>(JSON.stringify([projectId, state, jobType]))
  const { cursor, pageSize, includeTotal, fetchKey, applyPage } = pager

  useEffect(() => {
    void fetchRealProjects()
      .then((list) => setProjects([...list].sort((a, b) => a.name.localeCompare(b.name))))
      .catch(() => setProjects([]))
  }, [])

  // Load the current page from its own start cursor and replace its rows; page 1 also asks for the
  // total. `refresh` (the 5-second poll) does it without the loading state.
  const load = useCallback(
    async (mode: 'page' | 'refresh') => {
      const mine = ++seq.current
      if (mode === 'page') {
        setLoading(true)
        setError(null)
      }
      try {
        const res = await fetchAdminBulkJobs({
          ...filterQuery(projectId, state, jobType),
          limit: pageSize,
          before: cursor,
          includeTotal,
        })
        if (mine !== seq.current) return
        setRows(res.items)
        applyPage(res.items.length, includeTotal ? { total: res.total ?? null, totalCapped: res.totalCapped } : undefined)
      } catch (err: unknown) {
        if (mine !== seq.current) return
        setError(err instanceof Error ? err.message : 'Unable to load background jobs.')
        if (mode === 'page') setRows([])
      } finally {
        if (mine === seq.current) setLoading(false)
      }
    },
    // fetchKey covers the filters, page, size and cursor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetchKey],
  )

  useEffect(() => {
    void load('page')
  }, [load])

  // While any visible row is queued or running, refresh the page's rows every 5 seconds.
  const anyActive = rows.some((r) => r.status === 'queued' || r.status === 'running')
  useEffect(() => {
    if (!anyActive) return
    const timer = window.setInterval(() => void load('refresh'), ACTIVE_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [anyActive, load])

  function goNext() {
    const last = rows[rows.length - 1]
    if (last) pager.goNext(last.id)
  }

  function toggle(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const columns = 9

  return (
    <AdminPageShell title="Background Jobs">
      <AdminToolbar
        left={
          <>
            <select
              className="admin-select"
              aria-label="Project"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <select
              className="admin-select"
              aria-label="State"
              value={state}
              onChange={(e) => setState(e.target.value as StateFilter)}
            >
              <option value="all">All states</option>
              <option value="active">Active</option>
              <option value="finished">Finished</option>
              <option value="failed">Failed</option>
            </select>
            <select
              className="admin-select"
              aria-label="Type"
              value={jobType}
              onChange={(e) => setJobType(e.target.value)}
            >
              <option value="">All types</option>
              {Object.entries(BULK_JOB_TYPE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <button type="button" className="btn admin-btn-fit" onClick={() => void load('page')} disabled={loading}>
              Refresh
            </button>
          </>
        }
      />

      {error ? <div className="admin-error" style={{ marginBottom: 12 }}>{error}</div> : null}

      <AdminTable>
        <thead>
          <tr>
            <th>Started</th>
            <th>Project</th>
            <th>Type</th>
            <th>Started by</th>
            <th>Status</th>
            <th>Progress</th>
            <th>Finished</th>
            <th>Duration</th>
            <th>Attempts</th>
          </tr>
        </thead>
        <tbody>
          {loading && rows.length === 0 ? (
            <tr><td colSpan={columns}>Loading background jobs…</td></tr>
          ) : null}
          {!loading && rows.length === 0 && !error ? (
            <tr><td colSpan={columns}>No background jobs match these filters.</td></tr>
          ) : null}
          {rows.map((job) => {
            const started = job.startedAt ?? job.createdAt
            const running = job.status === 'running' || job.status === 'queued'
            const percent =
              job.total && job.total > 0 && job.processed !== null
                ? Math.min(100, Math.round((job.processed / job.total) * 100))
                : null
            const isOpen = expanded.has(job.id)
            const canExpand = job.status === 'failed' && !!job.lastError
            return (
              <Fragment key={job.id}>
                <tr
                  className={canExpand ? 'admin-bj-row-expandable' : undefined}
                  onClick={canExpand ? () => toggle(job.id) : undefined}
                  aria-expanded={canExpand ? isOpen : undefined}
                >
                  <td title={formatAuditTimestampTitle(started)}>{formatAuditTimestamp(started)}</td>
                  <td>
                    <span className="admin-bj-key">{job.projectKey}</span> {job.projectName}
                  </td>
                  <td>
                    {job.label}
                    {job.entityKey ? <span className="admin-bj-key admin-bj-ref">{job.entityKey}</span> : null}
                    <ResultLink job={job} />
                  </td>
                  <td>{job.actorName ?? 'System'}</td>
                  <td>
                    <span className={`admin-bj-pill admin-bj-${job.status}`}>{STATUS_LABEL[job.status]}</span>
                    {job.status === 'failed' && job.lastError ? (
                      <div className="admin-bj-error">
                        {canExpand ? <i className={`ti ${isOpen ? 'ti-chevron-down' : 'ti-chevron-right'}`} aria-hidden /> : null}
                        {firstLine(job.lastError)}
                      </div>
                    ) : null}
                  </td>
                  <td>
                    {running && percent !== null ? (
                      <div className="admin-bj-progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                        <div className="admin-bj-progress-fill" style={{ width: `${percent}%` }} />
                      </div>
                    ) : null}
                    {/* N-BUG-56: a running job whose total isn't known yet (a Testiny folder selection) shows no "0 of 0". */}
                    {job.total !== null && (job.total > 0 || !running) ? (
                      <span className="admin-bj-count">
                        {(job.processed ?? 0).toLocaleString('en-GB')} of {job.total.toLocaleString('en-GB')}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td title={job.finishedAt ? formatAuditTimestampTitle(job.finishedAt) : undefined}>
                    {job.finishedAt ? formatAuditTimestamp(job.finishedAt) : '—'}
                  </td>
                  <td>{duration(job)}</td>
                  <td>{job.attempts}</td>
                </tr>
                {canExpand && isOpen ? (
                  <tr className="admin-bj-detail">
                    <td colSpan={columns}>
                      <pre>{job.lastError}</pre>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            )
          })}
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
