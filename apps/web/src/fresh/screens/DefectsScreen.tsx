'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { FreshTopbar } from '../components/FreshTopbar'
import { EntityAttachmentsPanel } from '../components/EntityAttachmentsPanel'
import { useFresh } from '../data/FreshProvider'
import type { Case, DefectRunLink } from '../data/demo-model'
import { formatRelativeTime } from '../data/demo-model'
import { CaseLinkPicker } from '../components/CaseLinkPicker'
import { fetchRealCasesPage, realCaseToLocal } from '@/lib/testlane/case-client'
import { testRunCasePath } from '../lib/project-routes'
import { isRealId } from '@/lib/testlane/case-client'
import { type DefectStatus, type MockDefect } from '@/lib/testlane/mock-data'
import { ScreenLoading } from '../components/ScreenLoading'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { JiraLinkCreatePanel } from '../components/jira/JiraLinkCreatePanel'
import { JIRA_LINK_CREATE_GUARD_ID } from '../components/jira/jira-create-draft'
import { useGuardedClose } from '@/fresh/components/UnsavedChangesGuard'
import { DialogResizeHandles, useDialog } from '../components/useDialog'
import { fetchRealDefectLinkTargets, realDefectToLocal } from '@/lib/testlane/defect-client'
import { RichTextView } from '../components/RichTextField'
import { useUiPreferences } from '../hooks/useUiPreferences'
import { roleBlockedTitle, useRealProjectRole } from '../hooks/useRealProjectRole'
import { useSessionUser } from '@/lib/testlane/user-directory'
import { JiraIssueTypeIcon } from '../components/LinkedJiraIssuesTable'
import { jiraStatusPillClass, orderStatusChips } from '../lib/jira-display'
import { ListPager } from '../components/ListPager'

function jiraPriorityClass(priority?: string | null): string {
  const s = (priority ?? '').toLowerCase()
  if (s.includes('highest') || s.includes('critical') || s === 'blocker') return 'pri pr-crit'
  if (s.includes('high')) return 'pri pr-high'
  if (s.includes('low') || s.includes('lowest') || s.includes('trivial')) return 'pri pr-low'
  return 'pri pr-med'
}

const AVATAR_COLORS = ['#1976D2', '#00796B', '#5E35B1', '#C62828', '#EF6C00', '#455A64']

interface DefectExecutionLink {
  runId: string
  runKey: string
  runName: string
  caseId: string
  caseKey: string
  caseTitle: string
  status: string
  /** BUG-302: the run case the server named (Link execution's server search); links without the run being loaded. */
  testRunCaseId?: string
}

/** BUG-302: the server search's page size and the hint shown when there are more. */
const LINK_TARGETS_LIMIT = 50

/** BUG-316: + New defect's hover title when the role lacks defects.create (BUG-507's "Your role can't …" form). */
const CREATE_DEFECTS_BLOCKED_TITLE = "Your role can't create defects."

type DefectRow = MockDefect & {
  entityId: string
  description: string
  executionLinks: DefectExecutionLink[]
  caseIds: string[]
  externalKey?: string | null
  externalUrl?: string | null
  externalType?: string | null
  externalStatus?: string | null
  externalPriority?: string | null
  externalAssignee?: string | null
  /** WI-154: Jira's status category and type level, for the pill and the icon. */
  externalStatusCategory?: string | null
  externalTypeLevel?: number | null
}

type DefectLinkTarget = DefectExecutionLink

function avatarColor(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) | 0
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length]
}

function avatarInitials(name: string): string {
  return name
    .split(' ')
    .map((x) => x[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
}

function runLabel(linkedRunName?: string): string {
  if (!linkedRunName) return '—'
  const match = linkedRunName.match(/R\d+|#\d+|\d+/)
  return match?.[0] ?? linkedRunName.slice(0, 8)
}

export function DefectsScreen() {
  const {
    activeDefects,
    activeProject,
    activeCases,
    activeRuns,
    getCase,
    linkDefectToExecution,
    linkDefectToCase,
    unlinkDefectFromCase,
    ensureCasesLoaded,
    ingestDefect,
    loadDefectsPage,
    activeProjectDataLoading,
  } = useFresh()
  // BUG-316: the defect write controls follow the session's permission keys; all false while the role loads.
  const {
    canCreateDefects,
    canEditDefects,
    canAddAttachments,
    loaded: roleLoaded,
    failed: roleFailed,
  } = useRealProjectRole(activeProject.id)
  // BUG-330: view settings belong to the signed-in user, never the demo actor.
  const { prefs, update: updateUiPrefs } = useUiPreferences(useSessionUser()?.id)
  const searchParams = useSearchParams()
  const [search, setSearch] = useState('')
  const [pageSize, setPageSize] = useState(25)
  const [currentPage, setCurrentPage] = useState(1)
  // BUG-302: bumped after a server link so the page (and the defect's server runLinks) is fetched again.
  const [pageEpoch, setPageEpoch] = useState(0)
  const [serverPageIds, setServerPageIds] = useState<string[]>([])
  const [serverHasMore, setServerHasMore] = useState(false)
  const [serverKnownTotal, setServerKnownTotal] = useState<number | null>(null)
  const [pageLoading, setPageLoading] = useState(false)
  const useServerPaging = activeProject.source === 'real'
  const [statusFilter, setStatusFilter] = useState('all')
  const [priorityFilter, setPriorityFilter] = useState('all')
  // BUG-236: opens on the list alone; a row click, `?id=` or a newly linked defect opens the panel.
  const [detailOpen, setDetailOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  // WI-147: closing over a typed Create Jira issue form asks first; opening and a successful link stay direct.
  const closeCreate = useCallback(() => setCreating(false), [])
  const guardedCloseCreate = useGuardedClose(closeCreate, JIRA_LINK_CREATE_GUARD_ID)
  const createDialog = useDialog({ open: creating, onClose: guardedCloseCreate, resizable: true })

  // DFCT-08: resolve case/run refs from run executions that link this defect id.
  const linksByDefectId = useMemo(() => {
    const map = new Map<string, DefectExecutionLink[]>()
    for (const run of activeRuns) {
      for (const [caseId, ex] of Object.entries(run.executions ?? {})) {
        for (const defectId of ex.defects ?? []) {
          const c = getCase(caseId)
          if (!c) continue
          const links = map.get(defectId) ?? []
          links.push({
            runId: run.id,
            runKey: run.runKey,
            runName: run.name,
            caseId,
            caseKey: c.caseKey ?? c.id,
            caseTitle: c.title,
            status: ex.status,
          })
          map.set(defectId, links)
        }
      }
    }
    return map
  }, [activeRuns, getCase])

  const linkTargets = useMemo<DefectLinkTarget[]>(
    () =>
      activeRuns.filter((run) => !run.sealed && !run.archivedAt).flatMap((run) =>
        run.caseOrder.flatMap((caseId) => {
          const execution = run.executions[caseId]
          const testCase = getCase(caseId)
          if (!testCase || (execution?.status !== 'Failed' && execution?.status !== 'Blocked')) {
            return []
          }
          return [
            {
              runId: run.id,
              runKey: run.runKey,
              runName: run.name,
              caseId,
              caseKey: testCase.caseKey ?? testCase.id,
              caseTitle: testCase.title,
              status: execution.status,
            },
          ]
        }),
      ),
    [activeRuns, getCase],
  )

  const allDefects = useMemo(() => {
    // DFCT-01/02: real defects only — no MOCK_DEFECTS merge.
    const pageDefects = useServerPaging
      ? serverPageIds
          .map((id) => activeDefects.find((d) => d.id === id))
          .filter((d): d is (typeof activeDefects)[number] => !!d)
      : activeDefects
    return pageDefects.map((d): DefectRow => {
      // BUG-243: the server's links first (they survive a reload and cover runs not loaded here),
      // then links made in this session on loaded runs, once per run and case.
      const serverLinks: DefectExecutionLink[] = (d.runLinks ?? []).map((link) => ({
        runId: link.runId,
        runKey: link.runRef,
        runName: link.runTitle,
        caseId: link.caseId,
        caseKey: link.caseRef,
        caseTitle: link.caseTitle,
        status: link.status,
      }))
      const seen = new Set<string>()
      const links = [...serverLinks, ...(linksByDefectId.get(d.id) ?? [])].filter((link) => {
        const key = `${link.runId}:${link.caseId}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      const firstLink = links[0]
      return {
        entityId: d.id,
        id: d.defectKey,
        title: d.title,
        description: d.description ?? '',
        severity: d.severity,
        status: (d.status === 'In progress' ? 'in_progress' : d.status.toLowerCase()) as DefectStatus,
        module: activeProject.name,
        // BUG-372: the Jira assignee, or "—"; never the person who linked or imported the defect.
        owner: d.externalAssignee || '—',
        createdAt: formatRelativeTime(d.createdAt),
        // BUG-387: when the issue last changed in Jira (live from the list load), not when Testlane linked it.
        updatedAt: d.externalUpdatedAt ? formatRelativeTime(d.externalUpdatedAt) : '—',
        linkedCaseRef: firstLink?.caseKey,
        linkedRunName: firstLink
          ? `${firstLink.runKey} ${firstLink.runName}`
          : undefined,
        executionLinks: links,
        caseIds: d.caseIds ?? [],
        externalKey: d.externalKey,
        externalUrl: d.externalUrl,
        externalType: d.externalType,
        externalStatus: d.externalStatus,
        externalPriority: d.externalPriority,
        externalAssignee: d.externalAssignee,
        externalStatusCategory: d.externalStatusCategory,
        externalTypeLevel: d.externalTypeLevel,
      }
    })
  }, [activeDefects, activeProject.name, linksByDefectId, useServerPaging, serverPageIds])

  useEffect(() => {
    setCurrentPage(1)
  }, [search, statusFilter, priorityFilter, activeProject.id])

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
    void loadDefectsPage({ limit, offset }).then((result) => {
      if (cancelled) return
      setServerPageIds(result.defects.map((d) => d.id))
      setServerHasMore(result.hasMore)
      setServerKnownTotal(result.hasMore ? null : offset + result.defects.length)
      setPageLoading(false)
    }).catch(() => {
      if (!cancelled) setPageLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [useServerPaging, pageSize, currentPage, activeProject.id, loadDefectsPage, pageEpoch])

  // BUG-236: null means nothing chosen, so no panel (it opens only for a chosen row or `?id=`). BUG-178: a set
  // ID that isn't displayed shows the not-found line rather than falling back to another defect.
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null)

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return allDefects.filter((d) => {
      if (statusFilter !== 'all' && (d.externalStatus || '') !== statusFilter) return false
      if (priorityFilter !== 'all' && (d.externalPriority || '') !== priorityFilter) return false
      if (!q) return true
      return (
        d.id.toLowerCase().includes(q) ||
        d.title.toLowerCase().includes(q) ||
        d.module.toLowerCase().includes(q) ||
        d.owner.toLowerCase().includes(q) ||
        (d.linkedCaseRef?.toLowerCase().includes(q) ?? false)
      )
    })
  }, [search, statusFilter, priorityFilter, allDefects])

  const pageSizeNum = pageSize
  const totalDefects = useServerPaging
    ? (serverKnownTotal ?? (currentPage - 1) * pageSizeNum + filtered.length)
    : filtered.length
  const localTotalPages = Math.max(1, Math.ceil(totalDefects / pageSizeNum) || 1)
  const safePage = useServerPaging ? currentPage : Math.min(currentPage, localTotalPages)
  const displayed = useServerPaging
    ? filtered
    : filtered.slice((safePage - 1) * pageSizeNum, safePage * pageSizeNum)

  const selected = selectedEntityId == null
    ? null
    : (displayed.find((d) => d.entityId === selectedEntityId) ?? null)
  const listLoading = activeProjectDataLoading || pageLoading
  const selectedNotFound = detailOpen && selectedEntityId != null && !selected && !listLoading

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

  function selectDefect(entityId: string) {
    setSelectedEntityId(entityId)
    setDetailOpen(true)
  }

  // BUG-178/FU-1: one effect keyed on both, so a project switch after mount (a fresh load restores the
  // stored project first) can't clear the selection the URL asked for.
  const urlId = searchParams.get('id')
  useEffect(() => {
    setSelectedEntityId(urlId)
    if (urlId) setDetailOpen(true)
  }, [activeProject.id, urlId])

  const linkedCount = allDefects.filter((d) => d.executionLinks.length > 0).length
  // WI-154: one chip per status name (the filter matches by name), ordered To do, In progress, Done, then the rest.
  const jiraStatuses = useMemo(
    () =>
      orderStatusChips(allDefects.map((d) => ({ status: d.externalStatus, category: d.externalStatusCategory }))).map(
        (chip) => chip.status,
      ),
    [allDefects],
  )
  const jiraPriorities = useMemo(
    () => [...new Set(allDefects.map((d) => d.externalPriority).filter((s): s is string => Boolean(s)))].sort(),
    [allDefects],
  )

  function handleJiraLinked(defectId?: string, defect?: import('../data/demo-model').Defect) {
    setCreating(false)
    if (defect) ingestDefect(defect)
    if (!defectId) return
    setServerPageIds((ids) => (ids.includes(defectId) ? ids : [defectId, ...ids]))
    setSelectedEntityId(defectId)
    setDetailOpen(true)
  }

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'defects', 'Defects')}
        searchPlaceholder="Search defects…"
        showSearch={false}
        actions={
          <button
            type="button"
            className="btn btn-p"
            aria-disabled={!canCreateDefects}
            title={
              canCreateDefects
                ? undefined
                : roleBlockedTitle({ loaded: roleLoaded, failed: roleFailed }, CREATE_DEFECTS_BLOCKED_TITLE)
            }
            style={!canCreateDefects ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
            onClick={() => {
              if (!canCreateDefects) return
              if (creating) guardedCloseCreate()
              else setCreating(true)
            }}
          >
            + New defect
          </button>
        }
      />

      {creating ? (
        <div className="modal-backdrop" {...createDialog.getBackdropProps()}>
          <div className="create-dialog" style={createDialog.dialogStyle} {...createDialog.getDialogProps()}>
            <div className="shortcuts-hd" {...createDialog.getHeaderDragProps()}>
              <div className="shortcuts-title" id={createDialog.titleId}>New defect from Jira</div>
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
                Link an existing Jira issue or create a new one. Defects are not authored in Testlane.
              </div>
              {isRealId(activeProject.id) ? (
                <JiraLinkCreatePanel
                  projectId={activeProject.id}
                  itemType="defects"
                  onLinked={({ defectId, defect }) =>
                    handleJiraLinked(defectId, defect ? realDefectToLocal(defect) : undefined)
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
              <h3>Defects</h3>
              <span className="issue-catalog-count">
                {useServerPaging && serverKnownTotal == null
                  ? `${totalDefects}+`
                  : totalDefects}{' '}
                · {linkedCount} linked
              </span>
              <span className="tracker-shown">{displayed.length} shown</span>
              <div className="tracker-toolbar-right">
                <input
                  className="inp tracker-search"
                  type="search"
                  placeholder="Search ID, title, module…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <select
                  className="inp def-severity-select"
                  value={priorityFilter}
                  onChange={(e) => setPriorityFilter(e.target.value)}
                  aria-label="Priority filter"
                >
                  <option value="all">All priorities</option>
                  {jiraPriorities.map((priority) => (
                    <option key={priority} value={priority}>
                      {priority}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className={`chip${statusFilter === 'all' ? ' on' : ''}`}
                  onClick={() => setStatusFilter('all')}
                >
                  All
                </button>
                {jiraStatuses.map((status) => (
                  <button
                    type="button"
                    key={status}
                    className={`chip${statusFilter === status ? ' on' : ''}`}
                    onClick={() => setStatusFilter(status)}
                  >
                    {status}
                  </button>
                ))}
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
              <table className="tbl def-tbl">
                <thead>
                  <tr>
                    <th style={{ width: 100 }}>Key</th>
                    <th style={{ width: 44 }}>Type</th>
                    <th>Summary</th>
                    <th style={{ width: 90 }}>Priority</th>
                    <th style={{ width: 110 }}>Status</th>
                    <th style={{ width: 130 }}>Assignee</th>
                    <th style={{ width: 70 }}>Case</th>
                    <th style={{ width: 64 }}>Run</th>
                    <th style={{ width: 76 }}>Opened</th>
                  </tr>
                </thead>
                <tbody>
                  {listLoading ? (
                    <tr>
                      <td colSpan={9}>
                        <ScreenLoading label="Loading defects…" />
                      </td>
                    </tr>
                  ) : displayed.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="def-empty">
                        {totalDefects === 0 && !serverHasMore
                            ? 'No defects yet — create one with + New defect (Jira), or from a failed/blocked run result.'
                            : 'No defects match filters.'}
                      </td>
                    </tr>
                  ) : (
                    displayed.map((d) => (
                      <tr
                        key={d.entityId}
                        className={selected?.entityId === d.entityId ? 'sel' : ''}
                        onClick={() => selectDefect(d.entityId)}
                      >
                        <td className="tracker-id" onClick={(e) => e.stopPropagation()}>
                          {d.externalUrl ? (
                            <a href={d.externalUrl} target="_blank" rel="noreferrer">
                              {d.id}
                            </a>
                          ) : (
                            d.id
                          )}
                        </td>
                        <td className="linked-jira-type-cell"><JiraIssueTypeIcon issueType={d.externalType} level={d.externalTypeLevel} /></td>
                        <td className="def-title">{d.title}</td>
                        <td>
                          {d.externalPriority ? (
                            <span className={jiraPriorityClass(d.externalPriority)}>{d.externalPriority}</span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          {d.externalStatus ? (
                            <span className={jiraStatusPillClass('defects', d.externalStatusCategory, d.externalStatus)}>
                              <span className="pill-dot" />
                              {d.externalStatus}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          <div className="def-assignee">
                            {d.owner === '—' ? null : (
                              <span
                                className="def-av"
                                style={{ background: avatarColor(d.owner) }}
                              >
                                {avatarInitials(d.owner)}
                              </span>
                            )}
                            <span className="def-assignee-name">{d.owner}</span>
                          </div>
                        </td>
                        <td className="tracker-id">{d.linkedCaseRef ?? '—'}</td>
                        <td className="tracker-id">{runLabel(d.linkedRunName)}</td>
                        <td className="def-opened">{d.createdAt}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {totalDefects > 0 || serverHasMore ? (
              <ListPager
                page={safePage}
                pageSize={pageSizeNum}
                rowCount={displayed.length}
                total={useServerPaging ? serverKnownTotal : totalDefects}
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
          <DefectDetail
            defect={selected}
            projectId={activeProject.id}
            projectKey={activeProject.key}
            linkTargets={linkTargets}
            canEditLinks={canEditDefects}
            canAddAttachments={canAddAttachments}
            fetchLinkTargets={
              // BUG-302: a real project's picker reads the server; a demo project keeps the loaded runs' list.
              // BUG-316: only asked for when the Link execution row shows.
              canEditDefects && activeProject.source === 'real' && isRealId(selected.entityId)
                ? (q) => fetchRealDefectLinkTargets(activeProject.id, selected.entityId, { q, limit: LINK_TARGETS_LIMIT })
                : undefined
            }
            linkEpoch={pageEpoch}
            onClose={closeDetail}
            onLinkToExecution={(runId, caseId, testRunCaseId) =>
              linkDefectToExecution(runId, caseId, selected.entityId, {
                testRunCaseId,
                onLinked: () => setPageEpoch((n) => n + 1),
              })
            }
            onLinkCase={(caseId) => linkDefectToCase(caseId, selected.entityId)}
            onUnlinkCase={(caseId) => unlinkDefectFromCase(caseId, selected.entityId)}
            getCase={getCase}
            ensureCasesLoaded={ensureCasesLoaded}
            searchCases={async (query) => {
              if (activeProject.source !== 'real') {
                const q = query.trim().toLowerCase()
                return activeCases.filter(
                  (c) =>
                    !(selected.caseIds ?? []).includes(c.id) &&
                    (!q ||
                      (c.caseKey ?? '').toLowerCase().includes(q) ||
                      c.title.toLowerCase().includes(q)),
                )
              }
              const page = await fetchRealCasesPage(activeProject.id, {
                limit: 40,
                offset: 0,
                keyword: query.trim() || undefined,
                includeArchived: false,
                sortBy: 'title',
              })
              const linked = new Set(selected.caseIds ?? [])
              return page.cases.map(realCaseToLocal).filter((c) => !linked.has(c.id))
            }}
          />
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
              <div className="def-empty" role="status">
                This defect isn&apos;t on this page. It may be on another page, filtered out, or not in Jira yet.
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  )
}

function DefectDetail({
  defect,
  projectId,
  projectKey,
  canEditLinks,
  canAddAttachments,
  linkTargets,
  fetchLinkTargets,
  linkEpoch,
  onClose,
  onLinkToExecution,
  onLinkCase,
  onUnlinkCase,
  getCase,
  ensureCasesLoaded,
  searchCases,
}: {
  defect: DefectRow
  projectId: string
  projectKey: string
  /** BUG-316: defects.edit shows Link execution, Unlink and the test-case picker. */
  canEditLinks: boolean
  /** BUG-316: attachments.create lets the Attachments section add and remove files. */
  canAddAttachments: boolean
  linkTargets: DefectLinkTarget[]
  /** BUG-302: a real project's server search for the picker (none for a demo project). */
  fetchLinkTargets?: (q: string) => Promise<{ targets: DefectRunLink[]; hasMore: boolean }>
  /** Changes after each server link, so the picker asks again. */
  linkEpoch: number
  onClose: () => void
  onLinkToExecution: (runId: string, caseId: string, testRunCaseId?: string) => void
  onLinkCase: (caseId: string) => Promise<boolean>
  onUnlinkCase: (caseId: string) => void
  getCase: (caseId: string) => Case | undefined
  ensureCasesLoaded: (caseIds: string[]) => Promise<void>
  searchCases: (query: string) => Promise<Case[]>
}) {
  const [linkTarget, setLinkTarget] = useState('')
  const [foundCases, setFoundCases] = useState<Case[]>([])
  // BUG-302: the server's options, for the defect they were asked for (an answer for another defect is dropped).
  const [targetSearch, setTargetSearch] = useState('')
  const [debouncedTargetSearch, setDebouncedTargetSearch] = useState('')
  const [serverTargets, setServerTargets] = useState<{ defectId: string; targets: DefectLinkTarget[]; hasMore: boolean } | null>(null)

  useEffect(() => {
    setLinkTarget('')
    setTargetSearch('')
    setDebouncedTargetSearch('')
  }, [defect.entityId])

  useEffect(() => {
    const handle = window.setTimeout(() => setDebouncedTargetSearch(targetSearch.trim()), 250)
    return () => window.clearTimeout(handle)
  }, [targetSearch])

  useEffect(() => {
    if (!fetchLinkTargets) {
      setServerTargets(null)
      return
    }
    let cancelled = false
    const defectId = defect.entityId
    void fetchLinkTargets(debouncedTargetSearch)
      .then((page) => {
        if (cancelled) return
        setServerTargets({
          defectId,
          hasMore: page.hasMore,
          targets: page.targets.map((t) => ({
            runId: t.runId,
            runKey: t.runRef,
            runName: t.runTitle,
            caseId: t.caseId,
            caseKey: t.caseRef,
            caseTitle: t.caseTitle,
            status: t.status,
            testRunCaseId: t.testRunCaseId,
          })),
        })
      })
      .catch(() => {
        if (!cancelled) setServerTargets({ defectId, targets: [], hasMore: false })
      })
    return () => {
      cancelled = true
    }
    // fetchLinkTargets is a new function each render; the defect, search and link epoch are what change the answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defect.entityId, debouncedTargetSearch, linkEpoch, !!fetchLinkTargets])

  useEffect(() => {
    void ensureCasesLoaded(defect.caseIds)
  }, [defect.caseIds, ensureCasesLoaded])

  const linkedCases = useMemo(() => {
    return defect.caseIds
      .map((id) => getCase(id) ?? foundCases.find((c) => c.id === id))
      .filter((c): c is Case => !!c)
  }, [defect.caseIds, getCase, foundCases])

  const serverMode = !!fetchLinkTargets
  const availableLinkTargets = useMemo(() => {
    const existing = new Set(
      defect.executionLinks.map((link) => `${link.runId}::${link.caseId}`),
    )
    const pool = serverMode
      ? serverTargets && serverTargets.defectId === defect.entityId ? serverTargets.targets : []
      : linkTargets
    return pool.filter((target) => !existing.has(`${target.runId}::${target.caseId}`))
  }, [defect.executionLinks, defect.entityId, linkTargets, serverMode, serverTargets])
  const moreTargets = serverMode && serverTargets?.defectId === defect.entityId && serverTargets.hasMore

  function linkExecution() {
    const [runId, caseId, testRunCaseId] = linkTarget.split('::')
    if (!runId || !caseId) return
    onLinkToExecution(runId, caseId, testRunCaseId || undefined)
    setLinkTarget('')
  }

  return (
    <div className="issue-catalog-detail">
      <div className="tracker-detail-hd">
        <span className="tracker-id">{defect.id}</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="tracker-icon-btn" onClick={onClose} aria-label="Close panel">
          <i className="ti ti-x" style={{ fontSize: 16 }} />
        </button>
      </div>
      <div className="tracker-detail-intro">
        <h3 className="tracker-detail-title">{defect.title}</h3>
        <div className="tracker-detail-badges">
          <JiraIssueTypeIcon issueType={defect.externalType} level={defect.externalTypeLevel} />
          {defect.externalPriority ? (
            <span className={jiraPriorityClass(defect.externalPriority)}>{defect.externalPriority}</span>
          ) : null}
          {defect.externalStatus ? (
            <span className={jiraStatusPillClass('defects', defect.externalStatusCategory, defect.externalStatus)}>
              <span className="pill-dot" />
              {defect.externalStatus}
            </span>
          ) : null}
          {defect.owner && defect.owner !== '—' ? (
            <span className="def-detail-owner">
              <span className="def-av" style={{ background: avatarColor(defect.owner) }}>
                {avatarInitials(defect.owner)}
              </span>
              {defect.owner}
            </span>
          ) : null}
        </div>
      </div>
      <div className="tracker-detail-body">
        <div className="tracker-sec-label">Description</div>
        <div className="issue-ro-desc" style={{ marginBottom: 12 }}>
          {defect.description ? <RichTextView source={defect.description} /> : 'No description from Jira.'}
        </div>

        <div className="tracker-sec-label">Jira</div>
        <dl className="tracker-meta">
          <div>
            <dt>Type</dt>
            <dd>{defect.externalType || '—'}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>{defect.externalStatus || '—'}</dd>
          </div>
          <div>
            <dt>Priority</dt>
            <dd>{defect.externalPriority || '—'}</dd>
          </div>
          <div>
            <dt>Assignee</dt>
            <dd>{defect.externalAssignee || '—'}</dd>
          </div>
          <div>
            <dt>Updated in Jira</dt>
            <dd>{defect.updatedAt}</dd>
          </div>
        </dl>
        {defect.externalUrl ? (
          <div className="tracker-sec-val" style={{ marginBottom: 8 }}>
            <a href={defect.externalUrl} target="_blank" rel="noreferrer">
              {defect.externalKey ?? 'Open in Jira'}
            </a>
          </div>
        ) : (
          <div className="tracker-sec-val" style={{ marginBottom: 8 }}>
            No Jira ticket linked. Use <strong>+ New defect</strong> to link or create from Jira.
          </div>
        )}

        <div className="tracker-sec-label">Linked executions</div>
        <div className="def-execution-links">
          {defect.executionLinks.length === 0 ? (
            <div className="tracker-sec-val">No linked case/run execution yet.</div>
          ) : (
            defect.executionLinks.map((link) => (
              <Link
                key={`${link.runId}:${link.caseId}`}
                className="def-execution-link"
                href={testRunCasePath(projectKey, link.runKey, link.caseKey)}
              >
                <span className="tracker-id">{link.caseKey}</span>
                <span>{link.caseTitle}</span>
                <span className="mono-muted">{link.runKey}</span>
                <span>{link.status}</span>
              </Link>
            ))
          )}
        </div>
        {canEditLinks && serverMode ? (
          <input
            className="inp"
            style={{ width: '100%', marginBottom: 6 }}
            type="search"
            value={targetSearch}
            onChange={(event) => setTargetSearch(event.target.value)}
            placeholder="Search failed or blocked executions (case or run)…"
            aria-label={`Search failed or blocked executions to link to ${defect.id}`}
          />
        ) : null}
        {canEditLinks ? (
          <div className="tracker-link-execution">
            <select
              className="inp"
              value={linkTarget}
              onChange={(event) => setLinkTarget(event.target.value)}
              aria-label={`Failed or blocked execution to link to ${defect.id}`}
              disabled={availableLinkTargets.length === 0}
            >
              <option value="">
                {availableLinkTargets.length === 0
                  ? 'No unlinked failed/blocked executions'
                  : 'Select a failed or blocked execution…'}
              </option>
              {availableLinkTargets.map((target) => (
                <option
                  key={`${target.runId}:${target.caseId}`}
                  value={`${target.runId}::${target.caseId}::${target.testRunCaseId ?? ''}`}
                >
                  {target.caseKey} — {target.runKey} — {target.status}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm"
              onClick={linkExecution}
              disabled={!linkTarget}
            >
              Link execution
            </button>
          </div>
        ) : null}
        {canEditLinks && moreTargets ? (
          <div className="tracker-sec-val" style={{ fontSize: 11, color: 'var(--text3)' }}>
            Showing the newest {LINK_TARGETS_LIMIT}; search to find others.
          </div>
        ) : null}

        <div className="tracker-sec-label">Linked test cases</div>
        <div className="def-execution-links">
          {linkedCases.length === 0 ? (
            <div className="tracker-sec-val">No test cases linked at design time.</div>
          ) : (
            linkedCases.map((testCase) => (
              <div key={testCase.id} className="def-execution-link" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Link href={`/${projectKey}/testcases?id=${encodeURIComponent(testCase.id)}`} style={{ display: 'flex', gap: 8, flex: 1, minWidth: 0 }}>
                  <span className="tracker-id">{testCase.caseKey ?? testCase.id}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{testCase.title}</span>
                </Link>
                {canEditLinks ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onUnlinkCase(testCase.id)}
                    aria-label={`Unlink ${testCase.caseKey ?? testCase.id}`}
                  >
                    Unlink
                  </button>
                ) : null}
              </div>
            ))
          )}
        </div>
        {canEditLinks ? (
          <CaseLinkPicker
            unlinkedCases={[]}
            ariaLabel={`Link test cases to ${defect.id}`}
            onLinkOne={onLinkCase}
            searchRemote={async (query) => {
              const rows = await searchCases(query)
              setFoundCases((prev) => {
                const byId = new Map(prev.map((c) => [c.id, c]))
                for (const row of rows) byId.set(row.id, row)
                return [...byId.values()]
              })
              return rows
            }}
          />
        ) : null}

        <div className="tracker-sec-label">Linked in Testlane</div>
        <dl className="tracker-meta">
          <div>
            <dt>Created</dt>
            <dd>{defect.createdAt}</dd>
          </div>
        </dl>

        <div className="tracker-sec-label">Attachments</div>
        <EntityAttachmentsPanel
          projectId={projectId}
          entityType="defect"
          entityId={defect.entityId}
          emptyHint="Attach screenshots or files related to this defect."
          readOnly={!canAddAttachments}
        />
      </div>
    </div>
  )
}
