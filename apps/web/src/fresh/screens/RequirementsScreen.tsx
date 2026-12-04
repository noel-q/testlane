'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { FreshTopbar } from '../components/FreshTopbar'
import { useFresh } from '../data/FreshProvider'
import type { Case, Requirement, RequirementStatus } from '../data/demo-model'
import { formatRelativeTime } from '../data/demo-model'
import {
  requirementCoverageStatus,
  resolveRequirementCoverage,
  type RequirementCoverage,
  type RequirementCoverageStatus,
} from '../data/report-utils'
import { testCasePath, testRunCasePath } from '../lib/project-routes'
import { ScreenLoading } from '../components/ScreenLoading'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { roleBlockedTitle, useRealProjectRole } from '../hooks/useRealProjectRole'
import { useUiPreferences } from '../hooks/useUiPreferences'
import { useSessionUser } from '@/lib/testlane/user-directory'
import { JiraLinkCreatePanel } from '../components/jira/JiraLinkCreatePanel'
import { JIRA_LINK_CREATE_GUARD_ID } from '../components/jira/jira-create-draft'
import { useGuardedClose } from '@/fresh/components/UnsavedChangesGuard'
import { DialogResizeHandles, useDialog } from '../components/useDialog'
import { fetchRealCasesPage, isRealId, realCaseToLocal } from '@/lib/testlane/case-client'
import {
  fetchRealRequirementCoverage,
  realRequirementToLocal,
  type RealRequirementCoverage,
} from '@/lib/testlane/requirement-client'
import { RichTextView } from '../components/RichTextField'
import { JiraIssueTypeIcon } from '../components/LinkedJiraIssuesTable'
import { jiraStatusPillClass, orderStatusChips } from '../lib/jira-display'
import { CaseLinkPicker } from '../components/CaseLinkPicker'
import { ListPager } from '../components/ListPager'

type ReqFilter = string

/** N-BUG-18: one page of the panel's linked cases, read from the server. */
const LINKED_PAGE_SIZE = 50

interface PanelLinkedCases {
  requirementId: string
  cases: Case[]
  total: number
  hasMore: boolean
}

interface RequirementRow {
  id: string
  entityId: string
  title: string
  description: string
  status: RequirementStatus
  coverage: RequirementCoverage
  updated: string
  externalKey?: string | null
  externalUrl?: string | null
  externalSummary?: string | null
  externalStatus?: string | null
  externalType?: string | null
  externalPriority?: string | null
  externalAssignee?: string | null
  /** WI-154: Jira's status category and type level, for the pill and the icon. */
  externalStatusCategory?: string | null
  externalTypeLevel?: number | null
}

function coverageClass(status: RequirementCoverageStatus): string {
  if (status === 'Covered — passing') return 'pill p-pass'
  if (status === 'Covered — has failures') return 'pill p-fail'
  if (status === 'Covered — not run') return 'pill p-notrun'
  return 'pill p-block'
}

export function RequirementsScreen() {
  const {
    state,
    activeProject,
    activeRequirements,
    activeCases,
    activeRuns,
    linkRequirementToCase,
    unlinkRequirementFromCase,
    ingestRequirement,
    loadRequirementsPage,
    activeProjectDataLoading,
  } = useFresh()
  // BUG-330: view settings belong to the signed-in user, never the demo actor.
  const { prefs, update: updateUiPrefs } = useUiPreferences(useSessionUser()?.id)
  // BUG-316: requirements.edit shows Traceability's test-case picker and Unlink.
  const { canCreateRequirements, canEditRequirements, loaded: roleLoaded, failed: roleFailed } = useRealProjectRole(
    activeProject.id,
  )
  const searchParams = useSearchParams()
  const [filter, setFilter] = useState<ReqFilter>('all')
  const [search, setSearch] = useState('')
  const [pageSize, setPageSize] = useState(25)
  const [currentPage, setCurrentPage] = useState(1)
  const [serverPageIds, setServerPageIds] = useState<string[]>([])
  const [serverHasMore, setServerHasMore] = useState(false)
  const [serverKnownTotal, setServerKnownTotal] = useState<number | null>(null)
  const [pageLoading, setPageLoading] = useState(false)
  const useServerPaging = activeProject.source === 'real'
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  // BUG-236: opens on the list alone; a row click, `?id=` or a newly linked requirement opens the panel.
  const [detailOpen, setDetailOpen] = useState(false)
  // WI-147: closing over a typed Create Jira issue form asks first; opening and a successful link stay direct.
  const closeCreate = useCallback(() => setCreating(false), [])
  const guardedCloseCreate = useGuardedClose(closeCreate, JIRA_LINK_CREATE_GUARD_ID)
  const createDialog = useDialog({ open: creating, onClose: guardedCloseCreate, resizable: true })

  const rows = useMemo(() => {
    const coverageById = new Map(
      resolveRequirementCoverage(state, activeProject.id).map((coverage) => [
        coverage.requirementId,
        coverage,
      ]),
    )
    const pageReqs = useServerPaging
      ? serverPageIds
          .map((id) => activeRequirements.find((r) => r.id === id))
          .filter((r): r is Requirement => !!r)
      : activeRequirements
    // REQS-01: live data only — no STATIC_REQUIREMENTS fallback.
    const live: RequirementRow[] = pageReqs.map((req: Requirement) => {
      const coverage = coverageById.get(req.id) ?? {
        requirementId: req.id,
        linkedCaseCount: 0,
        passed: 0,
        failed: 0,
        blocked: 0,
        notRun: 0,
        status: 'Uncovered' as const,
      }
      return {
        id: req.requirementKey,
        entityId: req.id,
        title: req.title,
        description: req.description?.trim() ? req.description : '',
        status: req.status,
        coverage,
        // BUG-387: when the issue last changed in Jira (live from the list load), not when Testlane linked it.
        updated: req.externalUpdatedAt ? formatRelativeTime(req.externalUpdatedAt) : '—',
        externalKey: req.externalKey,
        externalUrl: req.externalUrl,
        externalSummary: req.externalSummary,
        externalStatus: req.externalStatus,
        externalType: req.externalType,
        externalPriority: req.externalPriority,
        externalAssignee: req.externalAssignee,
        externalStatusCategory: req.externalStatusCategory,
        externalTypeLevel: req.externalTypeLevel,
      }
    })
    return [...live].sort((a, b) => a.id.localeCompare(b.id))
  }, [state, activeProject.id, activeRequirements, useServerPaging, serverPageIds])

  useEffect(() => {
    setCurrentPage(1)
  }, [filter, search, activeProject.id])

  useEffect(() => {
    if (!useServerPaging) {
      setServerPageIds([])
      setServerHasMore(false)
      setServerKnownTotal(null)
      setPageLoading(false)
      return
    }
    let cancelled = false
    const limit = pageSize
    const offset = (currentPage - 1) * limit
    setPageLoading(true)
    void loadRequirementsPage({ limit, offset }).then((result) => {
      if (cancelled) return
      setServerPageIds(result.requirements.map((r) => r.id))
      setServerHasMore(result.hasMore)
      setServerKnownTotal(result.hasMore ? null : offset + result.requirements.length)
      setPageLoading(false)
    }).catch(() => {
      if (!cancelled) setPageLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [useServerPaging, pageSize, currentPage, activeProject.id, loadRequirementsPage])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter((r) => {
      if (filter !== 'all' && (r.externalStatus || '') !== filter) return false
      if (!q) return true
      return (
        r.id.toLowerCase().includes(q) ||
        r.title.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q)
      )
    })
  }, [rows, filter, search])

  const pageSizeNum = pageSize
  const totalRequirements = useServerPaging
    ? (serverKnownTotal ?? (currentPage - 1) * pageSizeNum + filtered.length)
    : filtered.length
  const localTotalPages = Math.max(1, Math.ceil(totalRequirements / pageSizeNum) || 1)
  const safePage = useServerPaging ? currentPage : Math.min(currentPage, localTotalPages)
  const displayed = useServerPaging
    ? filtered
    : filtered.slice((safePage - 1) * pageSizeNum, safePage * pageSizeNum)

  // BUG-236: null means nothing chosen, so no panel (it opens only for a chosen row or `?id=`). BUG-178: a set
  // ID that isn't displayed shows the not-found line rather than falling back to another requirement.
  const selected = selectedEntityId == null
    ? null
    : (displayed.find((r) => r.entityId === selectedEntityId) ?? null)
  const listLoading = activeProjectDataLoading || pageLoading
  const selectedNotFound = detailOpen && selectedEntityId != null && !selected && !listLoading
  const linkedCount = rows.filter((r) => r.coverage.linkedCaseCount > 0).length
  const selectedId = selected?.entityId ?? null
  const clientLinkedCases = useMemo(
    () =>
      selectedId
        ? activeCases.filter((testCase) => (testCase.requirementIds ?? []).includes(selectedId))
        : [],
    [activeCases, selectedId],
  )
  const unlinkedCases = useMemo(
    () =>
      selectedId && !useServerPaging
        ? activeCases.filter((testCase) => !(testCase.requirementIds ?? []).includes(selectedId))
        : [],
    [activeCases, selectedId, useServerPaging],
  )

  // N-BUG-18: on a real project the panel reads its coverage and linked cases from the server, so a large project
  // counts and lists every linked case, not only the ones loaded. Keyed on the id, not the row object, so a
  // re-render doesn't refetch; a bump of panelReload re-reads after a Link or Unlink. Until the first answer for a
  // requirement arrives, the panel shows the client-derived numbers rather than zeros.
  const [panelCoverage, setPanelCoverage] = useState<{ requirementId: string; counts: RealRequirementCoverage } | null>(null)
  const [panelLinked, setPanelLinked] = useState<PanelLinkedCases | null>(null)
  const [panelReload, setPanelReload] = useState(0)
  const [panelLoadingMore, setPanelLoadingMore] = useState(false)
  const panelRequirementRef = useRef<string | null>(null)
  panelRequirementRef.current = selectedId
  const serverPanelId = useServerPaging && selectedId && isRealId(selectedId) ? selectedId : null

  useEffect(() => {
    if (!serverPanelId) return
    let cancelled = false
    const projectId = activeProject.id
    void Promise.all([
      fetchRealRequirementCoverage(projectId, serverPanelId),
      fetchRealCasesPage(projectId, {
        linkedToRequirement: serverPanelId,
        limit: LINKED_PAGE_SIZE,
        offset: 0,
        includeArchived: false,
        sortBy: 'title',
      }),
    ])
      .then(([counts, page]) => {
        if (cancelled) return
        setPanelCoverage({ requirementId: serverPanelId, counts })
        const cases = page.cases.map(realCaseToLocal)
        setPanelLinked({
          requirementId: serverPanelId,
          cases,
          total: page.total ?? cases.length,
          hasMore: page.hasMore,
        })
      })
      .catch(() => {
        // Keep what the panel shows; the next selection or Link retries.
      })
    return () => {
      cancelled = true
    }
  }, [serverPanelId, activeProject.id, panelReload])

  async function loadMoreLinked() {
    if (!serverPanelId || !panelLinked || panelLinked.requirementId !== serverPanelId || panelLoadingMore) return
    const requirementId = serverPanelId
    setPanelLoadingMore(true)
    try {
      const page = await fetchRealCasesPage(activeProject.id, {
        linkedToRequirement: requirementId,
        limit: LINKED_PAGE_SIZE,
        offset: panelLinked.cases.length,
        includeArchived: false,
        sortBy: 'title',
      })
      if (panelRequirementRef.current !== requirementId) return
      setPanelLinked((prev) => {
        if (!prev || prev.requirementId !== requirementId) return prev
        const seen = new Set(prev.cases.map((c) => c.id))
        const more = page.cases.map(realCaseToLocal).filter((c) => !seen.has(c.id))
        return { ...prev, cases: [...prev.cases, ...more], total: page.total ?? prev.total, hasMore: page.hasMore }
      })
    } catch {
      // The button stays; the user can try again.
    } finally {
      setPanelLoadingMore(false)
    }
  }

  const serverCoverage =
    serverPanelId && panelCoverage?.requirementId === serverPanelId ? panelCoverage.counts : null
  const panelCoverageView: RequirementCoverage | null = selected
    ? serverCoverage
      ? { requirementId: selected.entityId, ...serverCoverage, status: requirementCoverageStatus(serverCoverage) }
      : selected.coverage
    : null
  const serverLinked = serverPanelId && panelLinked?.requirementId === serverPanelId ? panelLinked : null
  const linkedCases = serverLinked ? serverLinked.cases : clientLinkedCases

  const searchUnlinkedCases = useCallback(
    async (query: string): Promise<Case[]> => {
      if (!serverPanelId) return []
      const page = await fetchRealCasesPage(activeProject.id, {
        limit: 40,
        offset: 0,
        keyword: query.trim() || undefined,
        includeArchived: false,
        sortBy: 'title',
        notLinkedToRequirement: serverPanelId,
      })
      return page.cases.map(realCaseToLocal)
    },
    [activeProject.id, serverPanelId],
  )

  async function handleLinkOne(caseId: string, requirementId: string): Promise<boolean> {
    const ok = await linkRequirementToCase(caseId, requirementId)
    // A failed link leaves the card open with its error; only a saved one refreshes the panel.
    if (ok && serverPanelId === requirementId) setPanelReload((n) => n + 1)
    return ok
  }

  async function handleUnlink(caseId: string, requirementId: string) {
    const ok = await unlinkRequirementFromCase(caseId, requirementId)
    if (!ok || serverPanelId !== requirementId) return
    setPanelLinked((prev) =>
      prev && prev.requirementId === requirementId
        ? { ...prev, cases: prev.cases.filter((c) => c.id !== caseId), total: Math.max(0, prev.total - 1) }
        : prev,
    )
    setPanelReload((n) => n + 1)
  }

  // BUG-178/FU-1: one effect keyed on both, so a project switch after mount (a fresh load restores the
  // stored project first) can't clear the selection the URL asked for.
  const urlId = searchParams.get('id')
  useEffect(() => {
    setSelectedEntityId(urlId)
    if (urlId) setDetailOpen(true)
  }, [activeProject.id, urlId])

  // BUG-236: closing the panel clears the selection (no row stays highlighted) and drops `?id=` without a
  // history entry, so a reload opens the list only. The BUG-178/FU-1 effect then sees no id and keeps it null.
  function closeDetail() {
    setDetailOpen(false)
    setSelectedEntityId(null)
    const params = new URLSearchParams(window.location.search)
    if (!params.has('id')) return
    params.delete('id')
    const next = params.toString()
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${next ? `?${next}` : ''}`)
  }

  function handleJiraLinked(
    requirementId?: string,
    requirement?: Requirement,
  ) {
    setCreating(false)
    if (requirement) ingestRequirement(requirement)
    if (!requirementId) return
    setServerPageIds((ids) => (ids.includes(requirementId) ? ids : [requirementId, ...ids]))
    setSelectedEntityId(requirementId)
    setDetailOpen(true)
  }

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'requirements', 'Requirements')}
        showSearch={false}
        actions={
          <button
            type="button"
            className="btn btn-p"
            aria-disabled={!canCreateRequirements}
            title={
              canCreateRequirements
                ? undefined
                : roleBlockedTitle({ loaded: roleLoaded, failed: roleFailed }, "Your role can't create requirements.")
            }
            style={!canCreateRequirements ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
            onClick={() => {
              if (!canCreateRequirements) return
              if (creating) guardedCloseCreate()
              else setCreating(true)
            }}
          >
            + New requirement
          </button>
        }
      />

      {creating ? (
        <div className="modal-backdrop" {...createDialog.getBackdropProps()}>
          <div className="create-dialog" style={createDialog.dialogStyle} {...createDialog.getDialogProps()}>
            <div className="shortcuts-hd" {...createDialog.getHeaderDragProps()}>
              <div className="shortcuts-title" id={createDialog.titleId}>New requirement from Jira</div>
              <div className="dialog-window-actions">
                <button type="button" className="btn" onClick={createDialog.toggleMaximize} aria-label={createDialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
                  <i className={`ti ${createDialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
                </button>
                <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={guardedCloseCreate} aria-label="Close">
                  <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
                </button>
              </div>
            </div>
            <div className="create-body">
              <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 10 }}>
                Link an existing Jira issue or create a new one. Requirements are not authored in Testlane.
              </div>
              {isRealId(activeProject.id) ? (
                <JiraLinkCreatePanel
                  projectId={activeProject.id}
                  itemType="requirements"
                  onLinked={({ requirementId, requirement }) =>
                    handleJiraLinked(
                      requirementId,
                      requirement ? realRequirementToLocal(requirement) : undefined,
                    )
                  }
                />
              ) : (
                <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 8 }}>
                  Jira linking requires a real (persisted) project.
                </div>
              )}
            </div>
            <DialogResizeHandles dialog={createDialog} />
          </div>
        </div>
      ) : null}

      <div className="issue-catalog-lay">
        <div className="issue-catalog-list">
            <div className="tracker-toolbar">
              <h3>Requirements</h3>
              <span className="issue-catalog-count">
                {useServerPaging && serverKnownTotal == null
                  ? `${totalRequirements}+`
                  : totalRequirements}{' '}
                · {linkedCount} linked
              </span>
              <span className="tracker-shown">{displayed.length} shown</span>
              <div className="tracker-toolbar-right">
              <input
                className="inp tracker-search"
                type="search"
                placeholder="Search ID, title…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <div className="requirements-chips">
                <button
                  type="button"
                  className={`chip${filter === 'all' ? ' on' : ''}`}
                  onClick={() => setFilter('all')}
                >
                  All
                </button>
                {/* WI-154: one chip per status name, ordered To do, In progress, Done, then the rest. */}
                {orderStatusChips(rows.map((r) => ({ status: r.externalStatus, category: r.externalStatusCategory })))
                  .map(({ status }) => (
                    <button
                      key={status}
                      type="button"
                      className={`chip${filter === status ? ' on' : ''}`}
                      onClick={() => setFilter(status)}
                    >
                      {status}
                    </button>
                  ))}
              </div>
              <select
                className="inp"
                style={{ fontSize: 11, padding: '2px 6px' }}
                value={prefs.tableRowDensity}
                aria-label="Table row height"
                onChange={(e) =>
                  updateUiPrefs({ tableRowDensity: e.target.value as 'compact' | 'regular' | 'tall' })
                }
              >
                <option value="compact">Compact</option>
                <option value="regular">Regular</option>
                <option value="tall">Tall</option>
              </select>
              </div>
            </div>
            <div className="tracker-table-scroll">
              <table className="tbl requirements-tbl">
                <thead>
                  <tr>
                    <th style={{ width: 110 }}>Key</th>
                    <th style={{ width: 44 }}>Type</th>
                    <th>Summary</th>
                    <th style={{ width: 100 }}>Status</th>
                    <th style={{ width: 130 }}>Coverage</th>
                    <th style={{ width: 56, textAlign: 'right' }}>Cases</th>
                    <th style={{ width: 80 }} title="Last changed in Jira">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {listLoading ? (
                    <tr>
                      <td colSpan={7}>
                        <ScreenLoading label="Loading requirements…" />
                      </td>
                    </tr>
                  ) : displayed.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ textAlign: 'center', color: 'var(--text3)', padding: 24 }}>
                        {totalRequirements === 0 && !serverHasMore
                            ? 'No requirements yet — create one with + New requirement (Jira).'
                            : 'No requirements match filters.'}
                      </td>
                    </tr>
                  ) : null}
                  {displayed.map((row) => (
                    <tr
                      key={row.entityId}
                      className={selected?.entityId === row.entityId ? 'sel' : undefined}
                      onClick={() => {
                        setSelectedEntityId(row.entityId)
                        setDetailOpen(true)
                      }}
                    >
                      <td className="mono-muted" onClick={(e) => e.stopPropagation()}>
                        {row.externalUrl ? (
                          <a href={row.externalUrl} target="_blank" rel="noreferrer">
                            {row.id}
                          </a>
                        ) : (
                          row.id
                        )}
                      </td>
                      <td className="linked-jira-type-cell"><JiraIssueTypeIcon issueType={row.externalType} level={row.externalTypeLevel} /></td>
                      <td className="title-cell">{row.title}</td>
                      <td>
                        {row.externalStatus ? (
                          <span className={jiraStatusPillClass('requirements', row.externalStatusCategory, row.externalStatus)}>
                            <span className="pill-dot" />
                            {row.externalStatus}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <span
                          className={coverageClass(row.coverage.status)}
                          title={`${row.coverage.passed} passed, ${row.coverage.failed} failed, ${row.coverage.blocked} blocked, ${row.coverage.notRun} not run`}
                        >
                          <span className="pill-dot" />
                          {row.coverage.status}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right', fontFamily: 'var(--mono)', color: 'var(--text3)' }}>
                        {row.coverage.linkedCaseCount}
                      </td>
                      <td style={{ color: 'var(--text3)', whiteSpace: 'nowrap' }}>{row.updated}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {totalRequirements > 0 || serverHasMore ? (
              <ListPager
                page={safePage}
                pageSize={pageSizeNum}
                rowCount={displayed.length}
                total={useServerPaging ? serverKnownTotal : totalRequirements}
                hasNext={useServerPaging ? serverHasMore : safePage < localTotalPages}
                onPage={setCurrentPage}
                onPageSize={(size) => {
                  setPageSize(size)
                  setCurrentPage(1)
                }}
              />
            ) : null}
        </div>

        {detailOpen && selected ? (
          <>
            <div className="resizer-v" data-resize="issue-detail" data-min="360" data-max="640" />
            <div className="issue-catalog-detail">
              <div className="tracker-detail-hd">
                <span className="tracker-id">{selected.id}</span>
                <span style={{ flex: 1 }} />
                <button type="button" className="tracker-icon-btn" onClick={closeDetail} aria-label="Close panel">
                  <i className="ti ti-x" style={{ fontSize: 16 }} />
                </button>
              </div>
              <div className="tracker-detail-intro">
                <h3 className="tracker-detail-title">{selected.title}</h3>
                <div className="tracker-detail-badges">
                  <JiraIssueTypeIcon issueType={selected.externalType} level={selected.externalTypeLevel} />
                  {selected.externalStatus ? (
                    <span className={jiraStatusPillClass('requirements', selected.externalStatusCategory, selected.externalStatus)}>
                      <span className="pill-dot" />
                      {selected.externalStatus}
                    </span>
                  ) : null}
                  {panelCoverageView ? (
                    <span className={coverageClass(panelCoverageView.status)}>
                      <span className="pill-dot" />
                      {panelCoverageView.status}
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="tracker-detail-body">
                <div className="tracker-sec-label">Description</div>
                <div className="issue-ro-desc">
                  {selected.description ? <RichTextView source={selected.description} /> : 'No description from Jira.'}
                </div>

                <div className="tracker-sec-label">Jira</div>
                <dl className="tracker-meta">
                  <div>
                    <dt>Type</dt>
                    <dd>{selected.externalType || '—'}</dd>
                  </div>
                  <div>
                    <dt>Status</dt>
                    <dd>{selected.externalStatus || '—'}</dd>
                  </div>
                  <div>
                    <dt>Priority</dt>
                    <dd>{selected.externalPriority || '—'}</dd>
                  </div>
                  <div>
                    <dt>Assignee</dt>
                    <dd>{selected.externalAssignee || '—'}</dd>
                  </div>
                  <div>
                    <dt>Updated in Jira</dt>
                    <dd>{selected.updated}</dd>
                  </div>
                </dl>
                {selected.externalUrl ? (
                  <div className="tracker-sec-val" style={{ marginBottom: 8 }}>
                    <a href={selected.externalUrl} target="_blank" rel="noreferrer">
                      {selected.externalKey ?? 'Open in Jira'}
                    </a>
                  </div>
                ) : (
                  <div className="tracker-sec-val" style={{ marginBottom: 8 }}>
                    No Jira ticket linked. Use <strong>+ New requirement</strong> to link or create from Jira.
                  </div>
                )}

                <div className="tracker-sec-label">Coverage</div>
                <dl className="tracker-meta">
                  <div>
                    <dt>Linked cases</dt>
                    <dd>{panelCoverageView?.linkedCaseCount ?? 0}</dd>
                  </div>
                  <div>
                    <dt>Passed</dt>
                    <dd>{panelCoverageView?.passed ?? 0}</dd>
                  </div>
                  <div>
                    <dt>Failing / blocked</dt>
                    <dd>{(panelCoverageView?.failed ?? 0) + (panelCoverageView?.blocked ?? 0)}</dd>
                  </div>
                </dl>

                <div className="tracker-sec-label">Traceability</div>
                {canEditRequirements ? (
                  <CaseLinkPicker
                    key={selected.entityId}
                    unlinkedCases={serverPanelId ? [] : unlinkedCases}
                    ariaLabel={`Test cases to link to ${selected.id}`}
                    onLinkOne={(caseId) => handleLinkOne(caseId, selected.entityId)}
                    searchRemote={serverPanelId ? searchUnlinkedCases : undefined}
                  />
                ) : null}
                <div className="requirements-trace-list" style={{ marginTop: 10 }}>
                  {linkedCases.length === 0 ? (
                    <div className="tracker-sec-val">No linked test cases yet.</div>
                  ) : (
                    linkedCases.map((testCase) => {
                      const runs = activeRuns
                        .filter((run) => run.caseOrder.includes(testCase.id))
                        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                      return (
                        <div key={testCase.id} className="requirements-trace-case">
                          <div className="requirements-trace-case-link">
                            <Link
                              href={testCasePath(
                                activeProject.key,
                                testCase.caseKey ?? testCase.id,
                              )}
                            >
                              <span className="mono-muted">{testCase.caseKey}</span>
                              <span> {testCase.title}</span>
                            </Link>
                            {canEditRequirements ? (
                              <button
                                type="button"
                                className="btn btn-xs"
                                onClick={() => void handleUnlink(testCase.id, selected.entityId)}
                              >
                                Unlink
                              </button>
                            ) : null}
                          </div>
                          <div className="requirements-trace-runs">
                            {runs.length === 0 ? (
                              <span className="requirements-trace-empty">No run executions</span>
                            ) : (
                              runs.map((run) => (
                                <Link
                                  key={run.id}
                                  className="requirements-trace-run"
                                  href={testRunCasePath(
                                    activeProject.key,
                                    run.runKey,
                                    testCase.caseKey ?? testCase.id,
                                  )}
                                >
                                  <span className="mono-muted">{run.runKey}</span>
                                  <span>{run.name}</span>
                                  <span className="pill p-notrun">
                                    {run.executions[testCase.id]?.status ?? 'Not run'}
                                  </span>
                                </Link>
                              ))
                            )}
                          </div>
                        </div>
                      )
                    })
                  )}
                </div>
                {serverLinked && serverLinked.total > 0 ? (
                  <div className="requirements-trace-more" style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                    <span style={{ fontSize: 11, color: 'var(--text3)' }}>
                      Showing {serverLinked.cases.length} of {serverLinked.total}
                    </span>
                    {serverLinked.hasMore ? (
                      <button
                        type="button"
                        className="btn btn-xs"
                        disabled={panelLoadingMore}
                        onClick={() => void loadMoreLinked()}
                      >
                        {panelLoadingMore ? 'Loading…' : 'Show more'}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </>
        ) : selectedNotFound ? (
          <>
            <div className="resizer-v" data-resize="issue-detail" data-min="360" data-max="640" />
            <div className="issue-catalog-detail">
              <div className="tracker-detail-hd">
                <span style={{ flex: 1 }} />
                <button type="button" className="tracker-icon-btn" onClick={closeDetail} aria-label="Close panel">
                  <i className="ti ti-x" style={{ fontSize: 16 }} />
                </button>
              </div>
              <div role="status" style={{ textAlign: 'center', color: 'var(--text3)', padding: 24 }}>
                This requirement isn&apos;t on this page. It may be on another page or filtered out.
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  )
}
