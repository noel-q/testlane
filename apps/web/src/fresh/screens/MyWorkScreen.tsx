'use client'

import { useEffect, useMemo, useState } from 'react'
import { FreshTopbar } from '../components/FreshTopbar'
import { RunResultBar } from '../components/RunResultBar'
import { RunStatusInfographic } from '../components/RunStatusInfographic'
import { CaseIdHoverLink } from '../components/runs-v2/CaseIdHoverLink'
import { useProjectMemberOptions } from '../components/runs-v2/useProjectMemberOptions'
import { useFresh } from '../data/FreshProvider'
import type { ExecStatus } from '../data/demo-model'
import { EXEC_PILL_MAP } from '../data/ui-utils'
import { useRealProjectRole } from '../hooks/useRealProjectRole'
import { useUiPreferences } from '../hooks/useUiPreferences'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { testRunCasePath } from '../lib/project-routes'
import { ScreenLoading } from '../components/ScreenLoading'
import { useSessionUser } from '@/lib/testlane/user-directory'
import {
  fetchRealMyWork,
  fetchRealMyWorkRunCases,
  type MyWorkCaseSortBy,
  type MyWorkCaseStatus,
  type MyWorkFilters,
  type MyWorkSortDir,
  type RealMyWorkCaseCounts,
  type RealMyWorkCaseRow,
  type RealMyWorkRunSummary,
} from '@/lib/testlane/my-work-client'
import { toExecStatus } from '@/lib/testlane/run-client'
import { ListPager } from '../components/ListPager'

const STATUS_FILTERS: { value: MyWorkCaseStatus | ''; label: string }[] = [
  { value: '', label: 'Status all' },
  { value: 'not_run', label: 'Not run' },
  { value: 'pass', label: 'Passed' },
  { value: 'fail', label: 'Failed' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'skip', label: 'Skipped' },
]

const EMPTY_FILTERS: MyWorkFilters = { completed: false, includeClosed: false, q: '' }
const PAGE_SIZES = [10, 25, 50, 100] as const

function attentionKind(counts: RealMyWorkCaseCounts): 'fail' | 'block' | null {
  if (counts.failed > 0) return 'fail'
  if (counts.blocked > 0) return 'block'
  return null
}

function byAttentionFirst(a: RealMyWorkRunSummary, b: RealMyWorkRunSummary): number {
  const rank = (group: RealMyWorkRunSummary) => (attentionKind(group.counts) ? 0 : 1)
  return rank(a) - rank(b)
}

function formatCountLine(counts: RealMyWorkCaseCounts, includeAssigned: boolean): string {
  const parts: string[] = []
  if (includeAssigned) parts.push(`${counts.total} assigned`)
  parts.push(`${counts.notRun} not run`)
  if (counts.failed) parts.push(`${counts.failed} failed`)
  if (counts.blocked) parts.push(`${counts.blocked} blocked`)
  if (counts.passed) parts.push(`${counts.passed} passed`)
  if (counts.skipped) parts.push(`${counts.skipped} skipped`)
  return parts.join(' · ')
}

function visibleCaseTotal(counts: RealMyWorkCaseCounts, filters: MyWorkFilters): number {
  if (filters.status === 'pass') return counts.passed
  if (filters.status === 'fail') return counts.failed
  if (filters.status === 'blocked') return counts.blocked
  if (filters.status === 'skip') return counts.skipped
  if (filters.status === 'not_run') return counts.notRun
  if (filters.completed) return counts.passed + counts.skipped
  return counts.failed + counts.blocked + counts.notRun
}

function MyWorkCaseRowView({
  projectKey,
  runKey,
  row,
}: {
  projectKey: string
  runKey: string
  row: RealMyWorkCaseRow
}) {
  const status: ExecStatus = toExecStatus(row.status)
  return (
    <div className="mw-row">
      <CaseIdHoverLink
        caseKey={row.caseKey}
        href={testRunCasePath(projectKey, runKey, row.caseKey)}
        createdAt={row.caseCreatedAt}
        updatedAt={row.caseUpdatedAt}
      />
      <span className="mw-row-title">{row.title}</span>
      <span
        className={`pill ${EXEC_PILL_MAP[status]}`}
        style={{ fontSize: 9, padding: '1px 6px', textAlign: 'center' }}
      >
        {status}
      </span>
    </div>
  )
}

function RunProgress({ counts, summary }: { counts: RealMyWorkCaseCounts; summary: string }) {
  return (
    <div className="mw-run-progress">
      <RunResultBar
        passed={counts.passed}
        failed={counts.failed}
        blocked={counts.blocked}
        skipped={counts.skipped}
        notRun={counts.notRun}
        total={counts.total}
      />
      <div className="mw-run-counts">{summary}</div>
    </div>
  )
}

function MyWorkColumnHeaders({
  sortBy,
  sortDir,
  onSort,
}: {
  sortBy: MyWorkCaseSortBy | null
  sortDir: MyWorkSortDir
  onSort: (column: MyWorkCaseSortBy) => void
}) {
  const marker = (column: MyWorkCaseSortBy) =>
    sortBy === column ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''
  return (
    <div className="mw-col-hd">
      <button type="button" className="mw-col-sort" onClick={() => onSort('caseKey')}>
        Case{marker('caseKey')}
      </button>
      <button type="button" className="mw-col-sort" onClick={() => onSort('title')}>
        Title{marker('title')}
      </button>
      <button type="button" className="mw-col-sort" onClick={() => onSort('status')}>
        Status{marker('status')}
      </button>
    </div>
  )
}

function MyWorkRunPanel({
  group,
  projectId,
  projectKey,
  view,
  expanded,
  onToggle,
  assigneeUserId,
  filters,
  sortBy,
  sortDir,
  onSort,
}: {
  group: RealMyWorkRunSummary
  projectId: string
  projectKey: string
  view: 'table' | 'card'
  expanded: boolean
  onToggle: () => void
  assigneeUserId?: string
  filters: MyWorkFilters
  sortBy: MyWorkCaseSortBy | null
  sortDir: MyWorkSortDir
  onSort: (column: MyWorkCaseSortBy) => void
}) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(25)
  const [cases, setCases] = useState<RealMyWorkCaseRow[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setPage(1)
  }, [filters, sortBy, sortDir, pageSize, group.runId])

  useEffect(() => {
    if (!expanded) return
    let cancelled = false
    setLoading(true)
    setError(null)
    void fetchRealMyWorkRunCases(projectId, group.runId, {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      sortBy: sortBy ?? undefined,
      sortDir: sortBy ? sortDir : undefined,
      assigneeUserId,
      filters,
    })
      .then((result) => {
        if (cancelled) return
        setCases(result.cases)
        setTotal(result.total)
        setHasMore(result.hasMore)
      })
      .catch((reason: unknown) => {
        if (cancelled) return
        setCases([])
        setTotal(0)
        setHasMore(false)
        setError(reason instanceof Error ? reason.message : 'Unable to load assigned cases.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [expanded, projectId, group.runId, page, pageSize, sortBy, sortDir, assigneeUserId, filters])

  const stripe = attentionKind(group.counts)
  const counts = group.counts

  return (
    <div className={`panel mw-run${stripe ? ` mw-attn-${stripe}` : ''}`}>
      <div className="pnl-hd">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="mw-run-name">
            <span className="rp-runkey">{group.runKey}</span> {group.runTitle}
            {group.runStatus === 'sealed' ? (
              <span className="pill p-notrun" style={{ fontSize: 9, padding: '0 5px', marginLeft: 6 }}>
                Closed
              </span>
            ) : null}
          </div>
          {view === 'card' ? (
            <div className="mw-card-progress">
              <RunStatusInfographic
                pass={counts.passed}
                fail={counts.failed}
                blocked={counts.blocked}
                notrun={counts.notRun}
                skipped={counts.skipped}
                size={72}
                compact
                showDoneCount={false}
              />
            </div>
          ) : (
            <RunProgress counts={counts} summary={formatCountLine(counts, false)} />
          )}
        </div>
        <button
          type="button"
          className="mw-expand"
          aria-expanded={expanded}
          aria-label={expanded ? 'Collapse run' : 'Expand run'}
          onClick={onToggle}
        >
          <i className={`ti ti-chevron-${expanded ? 'down' : 'right'}`} />
        </button>
      </div>
      {expanded ? (
        <>
          <MyWorkColumnHeaders sortBy={sortBy} sortDir={sortDir} onSort={onSort} />
          <div className="mw-rows">
            {loading && cases.length === 0 ? (
              <div className="mw-empty-row">Loading assigned cases…</div>
            ) : error ? (
              <div className="mw-empty-row" role="alert">
                {error}
              </div>
            ) : cases.length === 0 ? (
              <div className="mw-empty-row">No assigned cases match the current filters.</div>
            ) : (
              cases.map((row) => (
                <MyWorkCaseRowView
                  key={row.testRunCaseId}
                  projectKey={projectKey}
                  runKey={group.runKey}
                  row={row}
                />
              ))
            )}
          </div>
          <ListPager
            page={page}
            pageSize={pageSize}
            pageSizes={PAGE_SIZES}
            rowCount={cases.length}
            total={total}
            hasNext={hasMore}
            loading={loading}
            onPage={setPage}
            onPageSize={(size) => {
              setPageSize(size)
              setPage(1)
            }}
          />
        </>
      ) : null}
    </div>
  )
}

/**
 * My Work — personal assigned run-case queue (NEW-08).
 * Server-filtered via GET /api/projects/:id/my-work (run summaries) plus
 * per-run case pages. Table + Card views; case-id links into RunsScreenV2.
 * No editing here.
 */
export function MyWorkScreen() {
  const { activeProject } = useFresh()
  const sessionUser = useSessionUser()
  const { canViewOthersWork } = useRealProjectRole(activeProject.id)
  const { members } = useProjectMemberOptions(activeProject.id)
  const { prefs, update } = useUiPreferences(sessionUser?.id)
  const view = prefs.myWorkView

  const [assigneeUserId, setAssigneeUserId] = useState<string | null>(null)
  const [filters, setFilters] = useState<MyWorkFilters>(EMPTY_FILTERS)
  const [appliedFilters, setAppliedFilters] = useState<MyWorkFilters>(EMPTY_FILTERS)
  const [groups, setGroups] = useState<RealMyWorkRunSummary[]>([])
  const [runOptions, setRunOptions] = useState<{ id: string; key: string; title: string }[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [sortByStatus, setSortByStatus] = useState(false)
  const [expandedRunIds, setExpandedRunIds] = useState<Set<string>>(new Set())
  const [collapsedRunIds, setCollapsedRunIds] = useState<Set<string>>(new Set())
  const [sortBy, setSortBy] = useState<MyWorkCaseSortBy | null>(null)
  const [sortDir, setSortDir] = useState<MyWorkSortDir>('asc')

  useEffect(() => {
    setAssigneeUserId(null)
    setFilters(EMPTY_FILTERS)
    setAppliedFilters(EMPTY_FILTERS)
    setSortByStatus(false)
    setExpandedRunIds(new Set())
    setCollapsedRunIds(new Set())
    setSortBy(null)
    setSortDir('asc')
    setRunOptions([])
  }, [activeProject.id])

  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedFilters(filters), 250)
    return () => window.clearTimeout(timer)
  }, [filters])

  useEffect(() => {
    if (!activeProject.id) return
    let cancelled = false
    setLoading(true)
    setError(null)
    const targetId = canViewOthersWork ? (assigneeUserId ?? undefined) : undefined
    void fetchRealMyWork(activeProject.id, {
      assigneeUserId: targetId,
      filters: appliedFilters,
    })
      .then((runs) => {
        if (cancelled) return
        setGroups(runs)
        if (!appliedFilters.runId) {
          setRunOptions(runs.map((run) => ({ id: run.runId, key: run.runKey, title: run.runTitle })))
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setGroups([])
          setError(reason instanceof Error ? reason.message : 'Unable to load my work.')
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeProject.id, assigneeUserId, appliedFilters, canViewOthersWork])

  const sortedGroups = useMemo(
    () => (sortByStatus ? [...groups].sort(byAttentionFirst) : groups),
    [groups, sortByStatus],
  )

  const caseCount = sortedGroups.reduce((n, group) => n + visibleCaseTotal(group.counts, appliedFilters), 0)
  const selectedAssignee = assigneeUserId ?? sessionUser?.id ?? ''
  const assignmentTab = filters.completed ? 'completed' : 'assignments'
  const targetAssigneeId = canViewOthersWork ? (assigneeUserId ?? undefined) : undefined

  function isExpanded(runId: string) {
    return view === 'card' ? expandedRunIds.has(runId) : !collapsedRunIds.has(runId)
  }

  function toggleExpanded(runId: string) {
    if (view === 'card') {
      setExpandedRunIds((prev) => {
        const next = new Set(prev)
        if (next.has(runId)) next.delete(runId)
        else next.add(runId)
        return next
      })
      return
    }
    setCollapsedRunIds((prev) => {
      const next = new Set(prev)
      if (next.has(runId)) next.delete(runId)
      else next.add(runId)
      return next
    })
  }

  function toggleSort(column: MyWorkCaseSortBy) {
    if (sortBy === column) setSortDir((dir) => (dir === 'asc' ? 'desc' : 'asc'))
    else {
      setSortBy(column)
      setSortDir('asc')
    }
  }

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'mywork', 'My Work')}
        subtitle={activeProject.name}
        searchPlaceholder="Search everything…"
      />
      <div className="mw-wrap">
        <div className="mw-controls">
          <div className="mw-controls-row">
            {canViewOthersWork ? (
              <label className="mw-ctl">
                <span className="mw-ctl-lbl">Work queue for</span>
                <select
                  className="rp-select"
                  value={selectedAssignee}
                  onChange={(e) => setAssigneeUserId(e.target.value || null)}
                >
                  {members.map((member) => (
                    <option key={member.userId} value={member.userId}>
                      {member.displayName}
                      {member.userId === sessionUser?.id ? ' (you)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="mw-ctl">
                <span className="mw-ctl-lbl">Your work</span>
              </span>
            )}
            <div className="mw-ftabs" role="tablist" aria-label="Assignment filter">
              <button
                type="button"
                role="tab"
                aria-selected={assignmentTab === 'assignments'}
                className={`mw-ftab${assignmentTab === 'assignments' ? ' on' : ''}`}
                onClick={() => setFilters((prev) => ({ ...prev, completed: false }))}
              >
                My assignments
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={assignmentTab === 'completed'}
                className={`mw-ftab${assignmentTab === 'completed' ? ' on' : ''}`}
                onClick={() => setFilters((prev) => ({ ...prev, completed: true }))}
              >
                Completed
              </button>
            </div>
            <span className="mw-total">
              {view === 'card' ? `${sortedGroups.length} run${sortedGroups.length === 1 ? '' : 's'}` : `${caseCount} remaining`}
            </span>
            <div className="mw-view-switch" role="group" aria-label="My Work view">
              <button
                type="button"
                className={`mw-view-btn${view === 'table' ? ' on' : ''}`}
                title="Table"
                aria-label="Table view"
                onClick={() => update({ myWorkView: 'table' })}
              >
                <i className="ti ti-list" />
              </button>
              <button
                type="button"
                className={`mw-view-btn${view === 'card' ? ' on' : ''}`}
                title="Card"
                aria-label="Card view"
                onClick={() => update({ myWorkView: 'card' })}
              >
                <i className="ti ti-layout-grid" />
              </button>
            </div>
          </div>
          <div className="mw-controls-row">
            <label className="mw-search">
              <i className="ti ti-search" aria-hidden />
              <input
                type="search"
                value={filters.q ?? ''}
                placeholder="Search cases, keys, runs"
                onChange={(e) => setFilters((prev) => ({ ...prev, q: e.target.value }))}
              />
            </label>
            <select
              className="rp-select"
              value={filters.runId ?? ''}
              aria-label="Filter by run"
              onChange={(e) =>
                setFilters((prev) => ({ ...prev, runId: e.target.value || undefined }))
              }
            >
              <option value="">Run all</option>
              {runOptions.map((run) => (
                <option key={run.id} value={run.id}>
                  {run.key} {run.title}
                </option>
              ))}
            </select>
            <select
              className="rp-select"
              value={filters.status ?? ''}
              aria-label="Filter by status"
              onChange={(e) =>
                setFilters((prev) => ({
                  ...prev,
                  status: (e.target.value || undefined) as MyWorkCaseStatus | undefined,
                }))
              }
            >
              {STATUS_FILTERS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            {view === 'table' ? (
              <button
                type="button"
                className={`btn${sortByStatus ? ' btn-p' : ''}`}
                aria-pressed={sortByStatus}
                onClick={() => setSortByStatus((on) => !on)}
              >
                Sort by status
              </button>
            ) : null}
            <label className="mw-check mw-check-end">
              <input
                type="checkbox"
                checked={Boolean(filters.includeClosed)}
                onChange={(e) => setFilters((prev) => ({ ...prev, includeClosed: e.target.checked }))}
              />
              Include closed runs
            </label>
          </div>
        </div>

        {loading ? (
          <ScreenLoading label="Loading my work…" />
        ) : error ? (
          <div className="panel rp-empty" role="alert">
            <i className="ti ti-alert-circle" style={{ fontSize: 30, color: 'var(--fail)', opacity: 0.7 }} />
            <div style={{ fontSize: 15, fontWeight: 600 }}>Unable to load My Work</div>
            <div style={{ fontSize: 12, color: 'var(--text3)', maxWidth: 380 }}>{error}</div>
          </div>
        ) : sortedGroups.length === 0 ? (
          <div className="panel rp-empty">
            <i className="ti ti-clipboard-check" style={{ fontSize: 30, color: 'var(--text3)', opacity: 0.6 }} />
            <div style={{ fontSize: 15, fontWeight: 600 }}>Nothing in this queue</div>
            <div style={{ fontSize: 12, color: 'var(--text3)', maxWidth: 380 }}>
              No {filters.includeClosed ? '' : 'open '}run executions in {activeProject.name} match the current filters.
            </div>
          </div>
        ) : (
          <div className={view === 'card' ? 'mw-card-grid' : 'mw-table'}>
            {sortedGroups.map((group) => (
              <MyWorkRunPanel
                key={group.runId}
                group={group}
                projectId={activeProject.id}
                projectKey={activeProject.key}
                view={view}
                expanded={isExpanded(group.runId)}
                onToggle={() => toggleExpanded(group.runId)}
                assigneeUserId={targetAssigneeId}
                filters={appliedFilters}
                sortBy={sortBy}
                sortDir={sortDir}
                onSort={toggleSort}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
