'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { isDirtyValue, useGuardedClose, useGuardedRouter, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '../data/FreshProvider'
import { runChainMembers, runChainRootId } from '../data/run-utils'
import { useProjectMemberOptions } from './runs-v2/useProjectMemberOptions'
import { testRunPath } from '../lib/project-routes'
import { DialogResizeHandles, useDialog } from './useDialog'
import {
  fetchRealRunMembershipsPage,
  fetchRealRunSummary,
  fetchRerunPreview,
  type RealRunMembershipListItem,
  type RealRunSummary,
  type RerunPreview,
} from '@/lib/testlane/run-client'

export type RerunInclude = 'failed' | 'failedBlocked' | 'notPassed' | 'custom'

type Status = 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'

interface CreateRerunModalProps {
  open: boolean
  /**
   * The run summary's id (large-project-pickers task-05): a run outside the newest 25 is a stub in the store,
   * so the popup reads its counts and members from the server, never from the store's run.
   */
  sourceRunId?: string
  /** The legacy RunsScreen (imported by nothing) still passes the store's run; only its id is read. */
  sourceRun?: { id: string }
  /** The active project (the run summary has no project id). */
  projectId?: string
  initialInclude?: RerunInclude
  onClose: () => void
}

const INCLUDE_STATUSES: Record<Exclude<RerunInclude, 'custom'>, Status[]> = {
  failed: ['fail'],
  failedBlocked: ['fail', 'blocked'],
  notPassed: ['fail', 'blocked', 'skip', 'not_run'],
}

const STATUS_LABEL: Record<Status, string> = { fail: 'Failed', blocked: 'Blocked', skip: 'Skipped', not_run: 'Not run', pass: 'Passed' }
const STATUS_ORDER: Status[] = ['fail', 'blocked', 'skip', 'not_run', 'pass']
const CUSTOM_PAGE = 250

const CREATE_RERUN_GUARD_ID = 'create-rerun-modal'

/** Custom selection: whole statuses, plus single members picked, minus single members left out. */
type CustomSelection = { statuses: Status[]; include: string[]; exclude: string[] }
const EMPTY_CUSTOM: CustomSelection = { statuses: [], include: [], exclude: [] }

export function CreateRerunModal(props: CreateRerunModalProps) {
  const sourceRunId = props.sourceRunId ?? props.sourceRun?.id
  if (!props.open || !sourceRunId) return null
  // Mounted only while open: a fresh open starts clean.
  return <CreateRerunDialog {...props} sourceRunId={sourceRunId} />
}

function CreateRerunDialog({
  sourceRunId,
  projectId: projectIdProp,
  initialInclude = 'failedBlocked',
  onClose,
}: CreateRerunModalProps & { sourceRunId: string }) {
  const router = useGuardedRouter()
  const { state, activeProject, createRerun } = useFresh()
  const projectId = projectIdProp ?? activeProject.id
  const { members } = useProjectMemberOptions(projectId)
  const [summary, setSummary] = useState<RealRunSummary | null>(null)
  const [preview, setPreview] = useState<RerunPreview | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [include, setInclude] = useState<RerunInclude>(initialInclude)
  const [custom, setCustom] = useState<CustomSelection>(EMPTY_CUSTOM)
  const [assignMode, setAssignMode] = useState<'keep' | 'reassign'>('keep')
  const [reassignTo, setReassignTo] = useState<string>('')
  const [name, setName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  // Status of every member the Custom list has shown: what a whole-status pick absorbs or drops.
  const seenRef = useRef(new Map<string, Status>())

  useEffect(() => {
    if (reassignTo || members.length === 0) return
    setReassignTo(members[0]!.userId)
  }, [members, reassignTo])

  useEffect(() => {
    let live = true
    Promise.all([fetchRealRunSummary(sourceRunId, projectId), fetchRerunPreview(sourceRunId, projectId)])
      .then(([nextSummary, nextPreview]) => {
        if (!live) return
        setSummary(nextSummary)
        setPreview(nextPreview)
      })
      .catch((err: unknown) => {
        if (live) setLoadError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      live = false
    }
  }, [sourceRunId, projectId])

  // "Re-run N" counts the loaded runs of this chain; a run outside the newest 25 is a stub, so it may be 1.
  const chainLength = useMemo(() => {
    const projectRuns = state.runs.filter((r) => r.projectId === projectId)
    const source = projectRuns.find((r) => r.id === sourceRunId)
    return source ? runChainMembers(projectRuns, runChainRootId(projectRuns, source)).length : 1
  }, [state.runs, projectId, sourceRunId])
  const defaultName = summary ? `${summary.title} · Re-run ${chainLength}` : ''

  const countFor = (statuses: Status[]) => statuses.reduce((n, s) => n + (preview?.byStatus[s] ?? 0), 0)
  // Excludes are only ever available members of a picked status, includes available members of another one.
  const customCount = countFor(custom.statuses) - custom.exclude.length + custom.include.length
  const included = include === 'custom' ? customCount : countFor(INCLUDE_STATUSES[include])
  const unavailable = (preview?.unavailable.archived ?? 0) + (preview?.unavailable.recycled ?? 0)

  const guardedClose = useGuardedClose(onClose, CREATE_RERUN_GUARD_ID)
  useUnsavedGuard({
    id: CREATE_RERUN_GUARD_ID,
    label: 'Create re-run',
    dirty: isDirtyValue(
      {
        include,
        custom: { statuses: [...custom.statuses].sort(), include: [...custom.include].sort(), exclude: [...custom.exclude].sort() },
        assignMode,
        // BUG-170: the member pre-selected once members load counts only while Reassign is chosen.
        reassignTo: assignMode === 'reassign' ? reassignTo : '',
        name: nameTouched ? name : '',
        nameTouched,
      },
      { include: initialInclude, custom: EMPTY_CUSTOM, assignMode: 'keep', reassignTo: '', name: '', nameTouched: false },
    ),
  })

  const dialog = useDialog({ open: true, onClose: guardedClose, resizable: true })

  const effectiveName = nameTouched ? name : defaultName

  function handleCreate() {
    if (!summary || included <= 0) return
    const rerun =
      include === 'custom'
        ? { statuses: custom.statuses, includeTestRunCaseIds: custom.include, excludeTestRunCaseIds: custom.exclude }
        : { statuses: INCLUDE_STATUSES[include] }
    // The server builds the re-run from the source run; the client never sends case ids.
    void createRerun({
      sourceRunId,
      projectId,
      name: effectiveName.trim() || defaultName,
      description: summary.description,
      rerun,
      assignMode,
      reassignTo: assignMode === 'reassign' ? reassignTo : undefined,
    }).then((result) => {
      if (result) router.push(testRunPath(activeProject.key, result.runKey))
    })
    onClose()
  }

  const counts = summary?.caseCounts

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>
            Create re-run{summary ? ` of ${summary.runRef} — ${summary.title}` : ''}
          </div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={guardedClose} aria-label="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body" style={{ maxHeight: '68vh', overflowY: 'auto' }}>
          {loadError ? <div className="rr-callout rr-warn" role="alert">Couldn&apos;t load the run: {loadError}</div> : null}
          {counts ? (
            <div className="rr-chips">
              <span className="pill p-pass" style={{ fontSize: 10, padding: '2px 7px' }}>✓ {counts.passed.toLocaleString('en-US')} Passed</span>
              <span className="pill p-fail" style={{ fontSize: 10, padding: '2px 7px' }}>✗ {counts.failed.toLocaleString('en-US')} Failed</span>
              <span className="pill p-block" style={{ fontSize: 10, padding: '2px 7px' }}>⊘ {counts.blocked.toLocaleString('en-US')} Blocked</span>
              <span className="pill p-notrun" style={{ fontSize: 10, padding: '2px 7px' }}>○ {counts.notRun.toLocaleString('en-US')} Not run</span>
            </div>
          ) : null}

          <div className="form-field">
            <label>Cases to include</label>
            {(['failed', 'failedBlocked', 'notPassed'] as const).map((opt) => (
              <label key={opt} className="rr-radio">
                <input type="radio" name="rr-include" checked={include === opt} onChange={() => setInclude(opt)} />
                <span>
                  {opt === 'failed' ? 'Failed only' : opt === 'failedBlocked' ? 'Failed + Blocked' : 'Everything except Passed'}{' '}
                  <span className="rr-count">({preview ? countFor(INCLUDE_STATUSES[opt]).toLocaleString('en-US') : '…'})</span>
                </span>
              </label>
            ))}
            <label className="rr-radio">
              <input type="radio" name="rr-include" checked={include === 'custom'} onChange={() => setInclude('custom')} />
              <span>
                Custom selection… <span className="rr-count">({customCount.toLocaleString('en-US')})</span>
              </span>
            </label>
            {include === 'custom' && preview ? (
              <CustomMembers
                sourceRunId={sourceRunId}
                projectId={projectId}
                preview={preview}
                value={custom}
                onChange={setCustom}
                seen={seenRef.current}
              />
            ) : null}
          </div>

          <div className="form-field">
            <label>Assignment</label>
            <label className="rr-radio">
              <input type="radio" name="rr-assign" checked={assignMode === 'keep'} onChange={() => setAssignMode('keep')} />
              <span>Keep original assignees</span>
            </label>
            <label className="rr-radio" style={{ alignItems: 'center' }}>
              <input type="radio" name="rr-assign" checked={assignMode === 'reassign'} onChange={() => setAssignMode('reassign')} />
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                Reassign all to
                <select value={reassignTo} disabled={assignMode !== 'reassign'} onChange={(e) => setReassignTo(e.target.value)} style={{ fontSize: 11.5 }}>
                  {members.map((member) => (
                    <option key={member.userId} value={member.userId}>{member.displayName}</option>
                  ))}
                </select>
              </span>
            </label>
          </div>

          <div className="form-field">
            <label>Name</label>
            <input
              value={effectiveName}
              onChange={(e) => {
                setName(e.target.value)
                setNameTouched(true)
              }}
            />
          </div>

          {preview && unavailable > 0 ? (
            <div className="rr-callout rr-warn">
              <i className="ti ti-alert-triangle" aria-hidden />
              <span>
                {unavailable.toLocaleString('en-US')} carried case{unavailable === 1 ? ' is' : 's are'} no longer available (
                {preview.unavailable.archived.toLocaleString('en-US')} archived, {preview.unavailable.recycled.toLocaleString('en-US')} in the
                recycle bin) and won&apos;t be included in this re-run
                {preview.unavailable.sampleRefs.length > 0
                  ? `: ${preview.unavailable.sampleRefs.join(', ')}${unavailable > preview.unavailable.sampleRefs.length ? ' and more' : ''}`
                  : ''}
                . They show greyed out under Custom selection.
              </span>
            </div>
          ) : null}

          <div className="rr-callout">
            <i className="ti ti-info-circle" aria-hidden />
            <span>
              The source run <strong>{summary?.runRef ?? ''}</strong> stays {summary?.status === 'sealed' ? 'closed' : 'as it is'} and untouched — its
              results are never overwritten. The re-run starts with all included cases at <em>Not run</em>.
            </span>
          </div>
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={guardedClose}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={!summary || !preview || included <= 0} onClick={handleCreate}>
            <i className="ti ti-repeat" style={{ fontSize: 12 }} /> Create re-run ({included.toLocaleString('en-US')} case{included === 1 ? '' : 's'})
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}

/**
 * The source run's members, 250 a page, searchable and filterable by status. Unavailable members are greyed
 * and can't be picked. Whole statuses are picked from the boxes above the list.
 */
function CustomMembers({
  sourceRunId,
  projectId,
  preview,
  value,
  onChange,
  seen,
}: {
  sourceRunId: string
  projectId: string
  preview: RerunPreview
  value: CustomSelection
  onChange: (next: CustomSelection) => void
  seen: Map<string, Status>
}) {
  const [query, setQuery] = useState('')
  const [q, setQ] = useState('')
  const [statusFilter, setStatusFilter] = useState<Status | ''>('')
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<{ rows: RealRunMembershipListItem[]; total: number; offset: number } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const token = useRef(0)

  useEffect(() => {
    const handle = window.setTimeout(() => setQ(query.trim()), 300)
    return () => window.clearTimeout(handle)
  }, [query])
  useEffect(() => setOffset(0), [q, statusFilter])
  useEffect(() => {
    const request = ++token.current
    setLoading(true)
    fetchRealRunMembershipsPage(sourceRunId, projectId, {
      limit: CUSTOM_PAGE,
      offset,
      filters: { ...(q ? { q } : {}), ...(statusFilter ? { result: statusFilter } : {}) },
    })
      .then((next) => {
        if (request !== token.current) return
        for (const row of next.memberships) seen.set(row.testRunCaseId, row.status as Status)
        setPage({ rows: next.memberships, total: next.total, offset })
        setError(null)
      })
      .catch((err: unknown) => {
        if (request === token.current) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (request === token.current) setLoading(false)
      })
  }, [sourceRunId, projectId, offset, q, statusFilter, seen])

  const statuses = new Set(value.statuses)
  const isOn = (row: RealRunMembershipListItem) =>
    row.caseAvailable &&
    ((statuses.has(row.status as Status) && !value.exclude.includes(row.testRunCaseId)) || value.include.includes(row.testRunCaseId))

  function toggleRow(row: RealRunMembershipListItem) {
    if (!row.caseAvailable) return
    const id = row.testRunCaseId
    if (statuses.has(row.status as Status)) {
      onChange({ ...value, exclude: value.exclude.includes(id) ? value.exclude.filter((x) => x !== id) : [...value.exclude, id] })
    } else {
      onChange({ ...value, include: value.include.includes(id) ? value.include.filter((x) => x !== id) : [...value.include, id] })
    }
  }

  function toggleStatus(status: Status) {
    // A whole status absorbs single picks of that status; dropping it drops the members left out of it.
    const ofStatus = (id: string) => seen.get(id) === status
    if (statuses.has(status)) {
      onChange({ statuses: value.statuses.filter((s) => s !== status), include: value.include, exclude: value.exclude.filter((id) => !ofStatus(id)) })
    } else {
      onChange({ statuses: [...value.statuses, status], include: value.include.filter((id) => !ofStatus(id)), exclude: value.exclude })
    }
  }

  // Labelled from the page on screen, so the range never runs ahead of the rows while the next page loads.
  const total = page?.total ?? 0
  const shownOffset = page?.offset ?? 0
  const pages = Math.max(1, Math.ceil(total / CUSTOM_PAGE))
  const current = Math.floor(shownOffset / CUSTOM_PAGE) + 1

  return (
    <div className="rr-custom">
      <div className="rr-custom-bar">
        {STATUS_ORDER.map((status) => (
          <label key={status} className="rr-custom-status-pick">
            <input type="checkbox" checked={statuses.has(status)} disabled={preview.byStatus[status] === 0} onChange={() => toggleStatus(status)} />
            All {STATUS_LABEL[status]} ({preview.byStatus[status].toLocaleString('en-US')})
          </label>
        ))}
      </div>
      <div className="rr-custom-bar">
        <input
          className="rr-custom-search"
          placeholder="Search cases in this run…"
          aria-label="Search cases in this run"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select aria-label="Filter by status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as Status | '')}>
          <option value="">All statuses</option>
          {STATUS_ORDER.map((status) => (
            <option key={status} value={status}>{STATUS_LABEL[status]}</option>
          ))}
        </select>
      </div>
      <div className="rr-custom-list" aria-busy={loading}>
        {error ? <div className="rr-custom-empty">Couldn&apos;t load the cases: {error}</div> : null}
        {page && page.rows.length === 0 && !loading ? <div className="rr-custom-empty">No cases match.</div> : null}
        {(page?.rows ?? []).map((row) => {
          const label = row.caseRecycled ? 'In recycle bin' : row.caseArchived ? 'Archived' : STATUS_LABEL[row.status as Status]
          return (
            <label
              key={row.testRunCaseId}
              className={`rr-custom-row${row.caseAvailable ? '' : ' off'}`}
              title={row.caseAvailable ? undefined : `${label}: not carried into the re-run`}
            >
              <input type="checkbox" checked={isOn(row)} disabled={!row.caseAvailable} onChange={() => toggleRow(row)} />
              <span className="rr-custom-key">{row.caseRef}</span>
              <span className="rr-custom-title">{row.title}</span>
              <span className="rr-custom-status">{label}</span>
            </label>
          )
        })}
      </div>
      <div className="rr-custom-pager">
        <span>
          {total > 0
            ? `${(shownOffset + 1).toLocaleString('en-US')}–${Math.min(shownOffset + CUSTOM_PAGE, total).toLocaleString('en-US')} of ${total.toLocaleString('en-US')}`
            : ''}
        </span>
        <span className="rr-custom-pages">
          <button type="button" className="btn btn-sm" disabled={shownOffset === 0 || loading} onClick={() => setOffset(Math.max(0, shownOffset - CUSTOM_PAGE))} aria-label="Previous page">‹</button>
          <span>Page {current} of {pages}</span>
          <button type="button" className="btn btn-sm" disabled={current >= pages || loading} onClick={() => setOffset(shownOffset + CUSTOM_PAGE)} aria-label="Next page">›</button>
          <button type="button" className="btn btn-sm" disabled={current >= pages || loading} onClick={() => setOffset((pages - 1) * CUSTOM_PAGE)} aria-label="Last page">»</button>
        </span>
      </div>
    </div>
  )
}
