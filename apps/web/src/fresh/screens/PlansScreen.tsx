'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import Link from 'next/link'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { RecycleBinView } from '../components/recycle-bin/RecycleBinView'
import { FreshTopbar } from '../components/FreshTopbar'
import { ListPager } from '../components/ListPager'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { RunDonut } from '../components/RunDonut'
import { RunResultBar } from '../components/RunResultBar'
import { RunStatusInfographic } from '../components/RunStatusInfographic'
import { useFresh } from '../data/FreshProvider'
import type {
  Case,
  DemoRun,
  Folder,
  QueryField,
  QueryOperator,
  TestPlan,
  TestQuery,
} from '../data/demo-model'
import {
  formatRelativeTime,
  newId,
  resolvePlanCases,
  runSummary,
} from '../data/demo-model'
import { formatAuditTimestamp, formatAuditTimestampTitle } from '../data/format-timestamp'
import { UserNameDisplay } from '../components/UserNameDisplay'
import { useSessionUser, useUserDirectory } from '@/lib/testlane/user-directory'
import { fetchRealPlanRunStats, previewRealPlanQueries } from '@/lib/testlane/plan-client'
import { fetchPickerCasesByIds, fetchRealCasesPage, type PickerCaseRow } from '@/lib/testlane/case-client'
import { PlanCasePickerModal } from '../components/PlanCasePickerModal'
import { parsePlanKey, planPath, projectPath, testRunPath } from '../lib/project-routes'
import { SchedulePlanModal, ScheduledRunsPanel } from '../components/ScheduledRunsPanel'
import { DialogResizeHandles, useDialog } from '../components/useDialog'
import { CreatePlanReportDialog, ReportReadyToast, type PlanReportRunOption } from '../components/CreateReportDialog'
import { reportErrorMessage } from '../components/ExportDrawer'
import { getExportContent, printReport, registerExportBlob } from '../data/export-utils'
import { viewerTimeZone, type PlanReportOptions } from '../data/report-options'
import { fetchRealExportContent, generateRealExport } from '@/lib/testlane/export-client'
import type { ScheduledRun } from '../data/demo-model'
import { caseFieldValueOptions, uniqueValues, type DerivableCaseField } from '../data/filter-options'
import { FILTER_REGISTRY, PLAN_PARITY_OPERATORS } from '../data/filter-registry'
import type { FilterFieldDef } from '../data/filter-registry'
import { wrapFlatConditions } from '../data/filter-model'
import type { FilterGroupSet } from '../data/filter-model'
import { ConditionBuilder } from '../components/ConditionBuilder'
import { ScreenLoading } from '../components/ScreenLoading'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { roleBlockedTitle, useRealProjectRole } from '../hooks/useRealProjectRole'
import { useUiPreferences } from '../hooks/useUiPreferences'

function planRunsForPlan(runs: DemoRun[], planId: string): DemoRun[] {
  return runs.filter((r) => r.planId === planId)
}

function openRunForPlan(runs: DemoRun[], planId: string): DemoRun | undefined {
  return planRunsForPlan(runs, planId)
    .filter((r) => !r.sealed && !r.archivedAt)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
}

function lastRunForPlan(runs: DemoRun[], planId: string): DemoRun | undefined {
  return planRunsForPlan(runs, planId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
}

function openRunCount(runs: DemoRun[], planId: string): number {
  return planRunsForPlan(runs, planId).filter((r) => !r.sealed && !r.archivedAt).length
}

function canonicalRunRef(runKey: string): string {
  const match = /^(?:TR-)?RUN-(\d+)$/i.exec(runKey) ?? /^(\d+)$/.exec(runKey)
  if (!match) return runKey
  return `RUN-${String(Number.parseInt(match[1], 10)).padStart(4, '0')}`
}

const PLAN_QUERY_FIELD_IDS = new Set<QueryField>(['title', 'priority', 'type', 'assignee', 'tags', 'caseKey'])

/** Plans stays on QueryField members; tags keep plan-parity operators (joined CSV). */
const PLAN_BUILDER_FIELDS: FilterFieldDef[] = FILTER_REGISTRY.cases
  .filter((field) => PLAN_QUERY_FIELD_IDS.has(field.id as QueryField))
  .map((field) => (field.id === 'tags' ? { ...field, operators: PLAN_PARITY_OPERATORS } : field))

const PRIORITY_CLASS: Record<Case['priority'], string> = {
  Critical: 'pri pr-crit',
  High: 'pri pr-high',
  Medium: 'pri pr-med',
  Low: 'pri pr-low',
}

function isDerivableCaseField(field: QueryField): field is DerivableCaseField {
  return field === 'priority' || field === 'type' || field === 'assignee' || field === 'tags'
}

function ConditionQueryBody({
  query,
  activeCases,
  userNames,
  onUpdate,
}: {
  query: TestQuery
  activeCases: Case[]
  userNames: string[]
  onUpdate: (patch: Partial<TestQuery>) => void
}) {
  const groupSet = wrapFlatConditions(query.conditions ?? [])

  function handleChange(next: FilterGroupSet) {
    const conditions = (next.groups[0]?.conditions ?? []).map((c) => ({
      field: c.field as QueryField,
      operator: c.operator as QueryOperator,
      value: c.value,
    }))
    onUpdate({ conditions })
  }

  return (
    <ConditionBuilder
      groups={false}
      fields={PLAN_BUILDER_FIELDS}
      groupSet={groupSet}
      onChange={handleChange}
      datalistPrefix={`plan-${query.id}`}
      defaultFieldId="priority"
      getValueChoices={(field) => {
        if (!isDerivableCaseField(field.id as QueryField)) return []
        return caseFieldValueOptions(field.id as DerivableCaseField, activeCases, userNames).map((value) => ({
          value,
          label: value,
        }))
      }}
    />
  )
}

function FolderQueryBody({
  query,
  activeFolders,
  onUpdate,
}: {
  query: TestQuery
  activeFolders: Folder[]
  onUpdate: (patch: Partial<TestQuery>) => void
}) {
  const selectedIds = new Set(query.folderIds ?? [])
  const unselectedFolders = activeFolders.filter((f) => !selectedIds.has(f.id))

  function addFolder(folderId: string) {
    if (!selectedIds.has(folderId)) {
      onUpdate({ folderIds: [...(query.folderIds ?? []), folderId] })
    }
  }

  function removeFolder(folderId: string) {
    onUpdate({ folderIds: (query.folderIds ?? []).filter((id) => id !== folderId) })
  }

  return (
    <>
      <div className="pl-folder-chips">
        {(query.folderIds ?? []).map((fid) => {
          const label =
            fid === '__unfiled__'
              ? 'No folder'
              : (activeFolders.find((f) => f.id === fid)?.name ?? fid)
          return (
            <span key={fid} className="pl-tagp">
              <i className="ti ti-folder" style={{ fontSize: 13 }} />
              {label}
              <button type="button" title="Remove folder" onClick={() => removeFolder(fid)}>
                <i className="ti ti-x" />
              </button>
            </span>
          )
        })}
      </div>
      {(unselectedFolders.length > 0 || !selectedIds.has('__unfiled__')) && (
        <select
          className="pl-folder-select"
          aria-label="Add folder to query"
          value=""
          onChange={(e) => {
            if (e.target.value) addFolder(e.target.value)
          }}
        >
          <option value="">+ Add folder…</option>
          {!selectedIds.has('__unfiled__') && <option value="__unfiled__">No folder</option>}
          {unselectedFolders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      )}
    </>
  )
}

function StaticQueryBody({
  query,
  activeCases,
  search,
  onSearch,
  onUpdate,
}: {
  query: TestQuery
  activeCases: Case[]
  search: string
  onSearch: (v: string) => void
  onUpdate: (patch: Partial<TestQuery>) => void
}) {
  const selected = new Set(query.caseIds ?? [])

  function toggle(caseId: string) {
    if (selected.has(caseId)) {
      onUpdate({ caseIds: (query.caseIds ?? []).filter((id) => id !== caseId) })
    } else {
      onUpdate({ caseIds: [...(query.caseIds ?? []), caseId] })
    }
  }

  const filtered = activeCases.filter((c) => {
    const q = search.toLowerCase()
    if (!q) return true
    return (
      c.title?.toLowerCase().includes(q) || (c.caseKey ?? '').toLowerCase().includes(q)
    )
  })

  return (
    <>
      <div className="pl-static-search">
        <input
          type="text"
          placeholder="Search cases…"
          value={search}
          onChange={(e) => onSearch(e.target.value)}
        />
      </div>
      <div className="pl-static-list">
        {filtered.map((c) => (
          <label key={c.id} className="pl-static-case-row">
            <input
              type="checkbox"
              checked={selected.has(c.id)}
              onChange={() => toggle(c.id)}
              style={{ flexShrink: 0 }}
            />
            <span className="pl-case-key">{c.caseKey ?? c.id}</span>
            <span
              style={{
                flex: 1,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {c.title}
            </span>
          </label>
        ))}
        {filtered.length === 0 && (
          <div style={{ fontSize: 11, color: 'var(--text3)', padding: '4px 0' }}>
            No cases match.
          </div>
        )}
      </div>
    </>
  )
}

/** Case rows by id, fetched as they're needed and kept per project (plan-tree-picker task-03). null: not an active case. */
type CaseRowCache = { projectId: string; rows: Map<string, PickerCaseRow | null> }
const NO_ROWS = new Map<string, PickerCaseRow | null>()

/**
 * The rows for `wanted` (ids in order), read with `fetchPickerCasesByIds` `chunkSize` at a time and cached, so
 * paging further or removing one id never re-reads what is already shown. A newer `wanted` drops a stale answer.
 */
function useCaseRows(projectId: string, wanted: string[], chunkSize: number) {
  const [cache, setCache] = useState<CaseRowCache>(() => ({ projectId, rows: new Map() }))
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const rows = cache.projectId === projectId ? cache.rows : NO_ROWS
  const missingKey = wanted.filter((id) => !rows.has(id)).join('\n')
  useEffect(() => {
    if (!missingKey) {
      setLoading(false)
      return
    }
    const missing = missingKey.split('\n')
    let cancelled = false
    setLoading(true)
    setFailed(false)
    void (async () => {
      const found = new Map<string, PickerCaseRow | null>()
      for (let i = 0; i < missing.length; i += chunkSize) {
        const chunk = missing.slice(i, i + chunkSize)
        const answer = await fetchPickerCasesByIds(projectId, chunk)
        if (cancelled) return null
        for (const id of chunk) found.set(id, null)
        for (const row of answer) found.set(row.id, row)
      }
      return found
    })()
      .then((found) => {
        if (cancelled || !found) return
        setCache((prev) => {
          const next = new Map(prev.projectId === projectId ? prev.rows : NO_ROWS)
          for (const [id, row] of found) next.set(id, row)
          return { projectId, rows: next }
        })
        setLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setFailed(true)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectId, missingKey, chunkSize, attempt])
  return { rows, loading, failed, retry: () => setAttempt((n) => n + 1) }
}

const STATIC_CARD_PAGE = 50

/**
 * A Static query's card on a real project (plan-tree-picker task-03, N-BUG-25): its own cases read by id, 50 at a
 * time, never the browser's loaded cases, so a case the browser never loaded is listed. Picking happens in the
 * tree (Edit in tree); ✕ takes a case out of this query.
 */
function StaticQueryServerBody({
  projectId,
  query,
  onUpdate,
  onEditInTree,
}: {
  projectId: string
  query: TestQuery
  onUpdate: (patch: Partial<TestQuery>) => void
  onEditInTree: () => void
}) {
  const ids = useMemo(() => [...new Set(query.caseIds ?? [])], [query.caseIds])
  const [limit, setLimit] = useState(STATIC_CARD_PAGE)
  const shownIds = useMemo(() => ids.slice(0, limit), [ids, limit])
  const { rows, loading, failed, retry } = useCaseRows(projectId, shownIds, STATIC_CARD_PAGE)
  const gone = shownIds.filter((id) => rows.get(id) === null).length

  return (
    <>
      <div className="pl-static-hd">
        <span>
          {ids.length.toLocaleString('en-US')} case{ids.length === 1 ? '' : 's'}
        </span>
        <button type="button" className="btn btn-sm" onClick={onEditInTree}>
          <i className="ti ti-list-tree" aria-hidden /> Edit in tree
        </button>
      </div>
      <div className="pl-static-list">
        {shownIds.map((id) => {
          const row = rows.get(id)
          if (!row) return null
          return (
            <div key={id} className="pl-static-case-row">
              <span className="pl-case-key">{row.caseRef}</span>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.title}</span>
              <button
                type="button"
                className="pl-iconbtn pl-iconbtn-sm"
                title="Remove from this selection"
                aria-label={`Remove ${row.caseRef} from this selection`}
                onClick={() => onUpdate({ caseIds: (query.caseIds ?? []).filter((x) => x !== id) })}
              >
                <i className="ti ti-x" />
              </button>
            </div>
          )
        })}
        {loading ? <div className="pl-static-note">Loading…</div> : null}
        {failed ? (
          <div className="pl-static-note">
            Couldn&apos;t load these cases.{' '}
            <button type="button" className="btn btn-sm" onClick={retry}>Retry</button>
          </div>
        ) : null}
      </div>
      {gone > 0 ? (
        <div className="pl-static-note">
          {gone.toLocaleString('en-US')} of these are archived or deleted and aren&apos;t in the plan.
        </div>
      ) : null}
      {ids.length > limit ? (
        <button type="button" className="btn btn-sm pl-static-more" onClick={() => setLimit((n) => n + STATIC_CARD_PAGE)}>
          Show more ({limit.toLocaleString('en-US')} of {ids.length.toLocaleString('en-US')})
        </button>
      ) : null}
    </>
  )
}

const RESOLVED_TABLE_PAGE = 100

/**
 * The Resolved test cases table on a real project once the server preview answered (plan-tree-picker task-03):
 * the resolved ids' rows read by id, 100 at a time, up to the 1,000 ids the preview returns. Source is the first
 * query holding the case, from one map built per preview answer.
 */
function ResolvedServerTable({
  projectId,
  resolution,
  queries,
}: {
  projectId: string
  resolution: { caseIds: string[]; byQueryId: Record<string, string[]>; total?: number }
  queries: TestQuery[]
}) {
  const [limit, setLimit] = useState(RESOLVED_TABLE_PAGE)
  // A new preview answer starts again at the first page.
  useEffect(() => setLimit(RESOLVED_TABLE_PAGE), [resolution])
  const shownIds = useMemo(() => resolution.caseIds.slice(0, limit), [resolution, limit])
  const { rows, loading, failed, retry } = useCaseRows(projectId, shownIds, RESOLVED_TABLE_PAGE)
  const sourceById = useMemo(() => {
    const map = new Map<string, string>()
    for (const q of queries) {
      for (const id of resolution.byQueryId[q.id] ?? []) if (!map.has(id)) map.set(id, q.title)
    }
    return map
  }, [resolution, queries])
  const total = resolution.total ?? resolution.caseIds.length

  if (total === 0) return <div className="pl-resolved-empty">No test cases match the current query groups.</div>
  return (
    <>
      <table>
        <thead>
          <tr>
            <th style={{ width: 70 }}>Key</th>
            <th>Title</th>
            <th style={{ width: 84 }}>Priority</th>
            <th style={{ width: 140 }}>Source</th>
          </tr>
        </thead>
        <tbody>
          {shownIds.map((id) => {
            const row = rows.get(id)
            if (!row) return null
            return (
              <tr key={id}>
                <td>
                  <span className="pl-resolved-case-key">{row.caseRef}</span>
                </td>
                <td>{row.title}</td>
                <td>
                  <span className={PRIORITY_CLASS[row.priority as Case['priority']] ?? 'pri'}>{row.priority}</span>
                </td>
                <td>
                  <span className="pl-tagp pl-resolved-source">{sourceById.get(id) ?? '—'}</span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="pl-resolved-more">
        {loading ? <span>Loading…</span> : null}
        {failed ? (
          <span>
            Couldn&apos;t load these cases.{' '}
            <button type="button" className="btn btn-sm" onClick={retry}>Retry</button>
          </span>
        ) : null}
        {!loading && resolution.caseIds.length > limit ? (
          <button type="button" className="btn btn-sm" onClick={() => setLimit((n) => n + RESOLVED_TABLE_PAGE)}>
            Show more ({limit.toLocaleString('en-US')} of {Math.min(total, resolution.caseIds.length).toLocaleString('en-US')})
          </button>
        ) : null}
        {resolution.caseIds.length <= limit && total > resolution.caseIds.length ? (
          <span>
            Showing the first {resolution.caseIds.length.toLocaleString('en-US')} of {total.toLocaleString('en-US')} cases.
          </span>
        ) : null}
      </div>
    </>
  )
}

interface QueryGroupCardProps {
  query: TestQuery
  resolvedCount: number
  activeCases: Case[]
  userNames: string[]
  activeFolders: Folder[]
  staticSearch: string
  onStaticSearch: (v: string) => void
  onUpdate: (patch: Partial<TestQuery>) => void
  onRemove: () => void
  /** Real projects (plan-tree-picker task-03): Static cards read their cases by id; Folder and Static cards get Edit in tree. */
  serverProjectId?: string
  onEditInTree?: () => void
}

function QueryGroupCard({
  query,
  resolvedCount,
  activeCases,
  userNames,
  activeFolders,
  staticSearch,
  onStaticSearch,
  onUpdate,
  onRemove,
  serverProjectId,
  onEditInTree,
}: QueryGroupCardProps) {
  const typeLabel =
    query.type === 'condition' ? 'CONDITION' : query.type === 'folder' ? 'FOLDER' : 'STATIC'

  return (
    <div className="pl-qg-card">
      <div className="pl-qg-hd">
        <span className="pl-qg-type">{typeLabel}</span>
        <span className="pl-qg-title">{query.title}</span>
        <span className="pl-cpill">{resolvedCount}</span>
        <button
          type="button"
          className="pl-iconbtn pl-iconbtn-sm"
          title="Remove query group"
          onClick={onRemove}
        >
          <i className="ti ti-x" />
        </button>
      </div>
      <div className="pl-qg-bd">
        {query.type === 'condition' && (
          <ConditionQueryBody
            query={query}
            activeCases={activeCases}
            userNames={userNames}
            onUpdate={onUpdate}
          />
        )}
        {query.type === 'folder' && (
          <FolderQueryBody query={query} activeFolders={activeFolders} onUpdate={onUpdate} />
        )}
        {query.type === 'folder' && serverProjectId && onEditInTree ? (
          <button type="button" className="btn btn-sm pl-edit-tree" onClick={onEditInTree}>
            <i className="ti ti-list-tree" aria-hidden /> Edit in tree
          </button>
        ) : null}
        {query.type === 'static' && serverProjectId && onEditInTree ? (
          <StaticQueryServerBody projectId={serverProjectId} query={query} onUpdate={onUpdate} onEditInTree={onEditInTree} />
        ) : null}
        {query.type === 'static' && !(serverProjectId && onEditInTree) && (
          <StaticQueryBody
            query={query}
            activeCases={activeCases}
            search={staticSearch}
            onSearch={onStaticSearch}
            onUpdate={onUpdate}
          />
        )}
      </div>
    </div>
  )
}

export function PlansScreen() {
  const router = useRouter()
  const pathname = usePathname()
  const {
    activeProject,
    activePlans,
    activeCases,
    activeFolders,
    activeRuns,
    addPlan,
    updatePlan,
    deletePlan,
    archivePlan,
    unarchivePlan,
    recycleBinRows,
    recordExport,
    fetchRecycleBin,
    duplicatePlan,
    ensurePlanCaseIds,
    spawnRunFromPlan,
    checkDueScheduledRuns,
    loadPlansPage,
    loadPlanByKey,
    activeProjectDataLoading,
    archivedPlans,
  } = useFresh()
  const { byId: userDirectoryById } = useUserDirectory(activeProject.id)
  // VF-26: the Overview's summary cards fold away; the choice is remembered per signed-in user in this
  // browser (the session user, as My Work does: the demo store's currentActor is the same for everyone).
  const sessionUser = useSessionUser()
  const { prefs: uiPrefs, update: updateUiPrefs } = useUiPreferences(sessionUser?.id)
  const summaryExpanded = uiPrefs.planSummaryExpanded
  const {
    canPurgePlans,
    canFireSchedules,
    canEditSchedules,
    canCreateRuns,
    canCreatePlans,
    canEditPlans,
    canDeletePlans,
    loaded: roleLoaded,
    failed: roleFailed,
  } = useRealProjectRole(activeProject.id)
  // BUG-507: a button dimmed for the role says why on hover (nothing while the role loads; BUG-512 if it failed).
  const roleRead = { loaded: roleLoaded, failed: roleFailed }
  // BUG-288: creating a schedule needs scheduledRuns.edit and testRuns.create, as createScheduledRun checks.
  const canSchedulePlan = canEditSchedules && canCreateRuns
  // BUG-268: a plan's Create test run re-resolves the plan (testPlans.edit), then creates the run (testRuns.create).
  const canSpawnRun = canCreateRuns && canEditPlans
  const spawnRunBlocked = canSpawnRun
    ? undefined
    : roleBlockedTitle(roleRead, "Your role can't create test runs from plans: it needs Create test runs and Edit test plans.")

  const planKeyFromUrl = parsePlanKey(pathname)
  const urlProjectKey = pathname.split('/').filter(Boolean)[0]?.toUpperCase() ?? ''
  const projectMismatch = !!urlProjectKey && urlProjectKey !== activeProject.key.toUpperCase()

  const [archivedView, setArchivedView] = useState(false)

  const selectedPlan = useMemo(() => {
    const pool = archivedView ? archivedPlans : activePlans
    return pool.find((p) => p.planKey === planKeyFromUrl) ?? null
  }, [archivedView, archivedPlans, activePlans, planKeyFromUrl])

  const [tab, setTab] = useState<'overview' | 'testcases'>('overview')
  const [planRunStats, setPlanRunStats] = useState<
    Record<string, { openRunCount: number; lastRunAt: string | null }>
  >({})

  useEffect(() => {
    let cancelled = false
    fetchRealPlanRunStats(activeProject.id)
      .then((stats) => {
        if (cancelled) return
        const next: Record<string, { openRunCount: number; lastRunAt: string | null }> = {}
        for (const row of stats) next[row.planId] = row
        setPlanRunStats(next)
      })
      .catch((err) => {
        console.warn('[testlane] Could not load plan run stats; falling back to cached runs:', err)
      })
    return () => {
      cancelled = true
    }
  }, [activeProject.id, activeRuns.length])
  const [listSearch, setListSearch] = useState('')
  const [pageSize, setPageSize] = useState(25)
  const [currentPage, setCurrentPage] = useState(1)
  const [serverPageIds, setServerPageIds] = useState<string[]>([])
  const [serverHasMore, setServerHasMore] = useState(false)
  const [serverKnownTotal, setServerKnownTotal] = useState<number | null>(null)
  const [pageLoading, setPageLoading] = useState(false)
  const [planLookupDone, setPlanLookupDone] = useState(!planKeyFromUrl)
  const planLookupKeyRef = useRef<string | null>(null)
  const useServerPaging = activeProject.source === 'real'
  const [createPlanOpen, setCreatePlanOpen] = useState(false)
  const [createPlanTitle, setCreatePlanTitle] = useState('')
  const [createPlanDesc, setCreatePlanDesc] = useState('')
  const [editPlanOpen, setEditPlanOpen] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editDesc, setEditDesc] = useState('')
  const [spawnRunOpen, setSpawnRunOpen] = useState(false)
  const [spawnRunName, setSpawnRunName] = useState('')
  const [spawnRunDesc, setSpawnRunDesc] = useState('')
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [rowMenuOpen, setRowMenuOpen] = useState<string | null>(null)
  const [rowMenuPos, setRowMenuPos] = useState<{ x: number; y: number } | null>(null)
  const moreMenuRef = useRef<HTMLDivElement>(null)
  const rowMenuRef = useRef<HTMLDivElement>(null)
  const addQueryRef = useRef<HTMLDivElement>(null)
  const runBarHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [pendingQueries, setPendingQueries] = useState<TestQuery[] | null>(null)
  const [addQueryMenuOpen, setAddQueryMenuOpen] = useState(false)
  // plan-tree-picker task-03: the Select cases and folders tree (real projects).
  const [treeOpen, setTreeOpen] = useState(false)
  const [staticSearch, setStaticSearch] = useState<Record<string, string>>({})
  const [runBarTooltip, setRunBarTooltip] = useState<{
    run: DemoRun
    x: number
    y: number
  } | null>(null)
  const [planMaximized, setPlanMaximized] = useState(false)
  const [scheduleModal, setScheduleModal] = useState<{ plan: TestPlan | null; edit: ScheduledRun | null } | null>(null)
  const [recycleBinView, setRecycleBinView] = useState(false)
  const [plansListEpoch, setPlansListEpoch] = useState(0)
  const PLAN_BIN_KEY = 'testlane-plans-recycle-bin'

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (window.sessionStorage.getItem(PLAN_BIN_KEY) === '1') {
      window.sessionStorage.removeItem(PLAN_BIN_KEY)
      setRecycleBinView(true)
    }
  }, [])

  const planRecycleBinRows = useMemo(
    () => recycleBinRows.filter((row) => row.entityType === 'test_plan'),
    [recycleBinRows],
  )

  useEffect(() => {
    if (!recycleBinView) return
    setCreatePlanOpen(false)
    void fetchRecycleBin(activeProject.id)
  }, [recycleBinView, activeProject.id, fetchRecycleBin])

  // Area F: ask the server to create any due scheduled runs once when the Plans screen loads (WI-39).
  const firedOnLoad = useRef(false)
  useEffect(() => {
    if (!canFireSchedules) return
    if (firedOnLoad.current) return
    firedOnLoad.current = true
    void checkDueScheduledRuns()
  }, [checkDueScheduledRuns, canFireSchedules])

  useEffect(() => {
    setCurrentPage(1)
  }, [listSearch, activeProject.id])

  useEffect(() => {
    if (!planKeyFromUrl) {
      setPlanLookupDone(true)
      return
    }
    if (activePlans.some((p) => p.planKey === planKeyFromUrl) || archivedPlans.some((p) => p.planKey === planKeyFromUrl)) {
      setPlanLookupDone(true)
      return
    }
    if (!useServerPaging) {
      setPlanLookupDone(true)
      return
    }
    // WI-21: one request by key, once per key and project. The ref (not a cleanup flag) keeps the answer when the
    // plan it adds to the store re-runs this effect, so a found archived plan still switches the view.
    const lookupKey = `${activeProject.id}|${planKeyFromUrl}`
    if (planLookupKeyRef.current === lookupKey) return
    planLookupKeyRef.current = lookupKey
    void loadPlanByKey(planKeyFromUrl)
      .catch(() => null)
      .then((plan) => {
        if (planLookupKeyRef.current !== lookupKey) return
        if (plan?.status === 'archived') {
          setArchivedView(true)
          setRecycleBinView(false)
        }
        setPlanLookupDone(true)
      })
  }, [planKeyFromUrl, loadPlanByKey, useServerPaging, activeProject.id, activePlans, archivedPlans])

  useEffect(() => {
    if (!useServerPaging || recycleBinView) {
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
    void loadPlansPage({ limit, offset, archived: archivedView }).then((result) => {
      if (cancelled) return
      setServerPageIds(result.plans.map((p) => p.id))
      setServerHasMore(result.hasMore)
      setServerKnownTotal(result.hasMore ? null : offset + result.plans.length)
      setPageLoading(false)
    }).catch(() => {
      if (!cancelled) setPageLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [useServerPaging, pageSize, currentPage, activeProject.id, loadPlansPage, plansListEpoch, archivedView, recycleBinView])

  const filteredPlans = useMemo(() => {
    const q = listSearch.trim().toLowerCase()
    const pool = archivedView ? archivedPlans : activePlans
    const source = useServerPaging
      ? serverPageIds
          .map((id) => pool.find((p) => p.id === id))
          .filter((p): p is TestPlan => !!p)
      : pool
    if (!q) return source
    return source.filter(
      (p) => p.title.toLowerCase().includes(q) || p.planKey.toLowerCase().includes(q),
    )
  }, [activePlans, archivedPlans, archivedView, listSearch, useServerPaging, serverPageIds])

  const pageSizeNum = pageSize
  const totalPlans = useServerPaging
    ? (serverKnownTotal ?? (currentPage - 1) * pageSizeNum + filteredPlans.length)
    : filteredPlans.length
  const localTotalPages = Math.max(1, Math.ceil(totalPlans / pageSizeNum) || 1)
  const safePage = useServerPaging
    ? currentPage
    : Math.min(currentPage, localTotalPages)
  const displayedPlans = useServerPaging
    ? filteredPlans
    : filteredPlans.slice((safePage - 1) * pageSizeNum, safePage * pageSizeNum)

  const [serverResolution, setServerResolution] = useState<{
    caseIds: string[]
    byQueryId: Record<string, string[]>
    /** BUG-301: each group's full count (the lists stop at 1,000). */
    countsByQueryId?: Record<string, number>
    /** BUG-301: the full distinct count (`caseIds` stops at 1,000). */
    total?: number
  } | null>(null)
  const [resolveFailed, setResolveFailed] = useState(false)

  const resolvedCases = useMemo(() => {
    if (!selectedPlan) return []
    if (selectedPlan.resolvedCaseIds) {
      const byId = new Map(activeCases.map((c) => [c.id, c]))
      return selectedPlan.resolvedCaseIds
        .map((id) => byId.get(id))
        .filter((c): c is Case => c != null)
    }
    return resolvePlanCases(selectedPlan, activeCases, activeFolders)
  }, [selectedPlan, activeCases, activeFolders])

  // BUG-117: N is the plan's resolved count from the server, not the cases the browser happened to load; BUG-216: the
  // server's caseCount first, which plan writes keep current (they no longer send the case list).
  const planCaseCount = selectedPlan?.resolvedCaseCount ?? selectedPlan?.resolvedCaseIds?.length ?? resolvedCases.length
  // BUG-117: M is the project's count of cases neither archived nor in the Recycle Bin, from the server (one row
  // fetched, its `total` read), for the plan whose Overview is open; a demo project counts its loaded cases.
  const [projectCaseTotal, setProjectCaseTotal] = useState<{ projectId: string; planId: string; total: number } | null>(null)
  const selectedPlanId = selectedPlan?.id
  // BUG-301: a plan with no stored query arrives without its ids; load them when its Test cases tab opens.
  const casesPending = selectedPlan?.caseIdsPending === true
  useEffect(() => {
    if (projectMismatch || !selectedPlanId || !casesPending || tab !== 'testcases') return
    void ensurePlanCaseIds(selectedPlanId)
  }, [projectMismatch, selectedPlanId, casesPending, tab, ensurePlanCaseIds])
  useEffect(() => {
    if (!useServerPaging || projectMismatch || !selectedPlanId || tab !== 'overview') return
    const projectId = activeProject.id
    let cancelled = false
    void fetchRealCasesPage(projectId, { limit: 1, offset: 0, includeArchived: false })
      .then((page) => {
        if (!cancelled && typeof page.total === 'number') {
          setProjectCaseTotal({ projectId, planId: selectedPlanId, total: page.total })
        }
      })
      .catch(() => {
        // No toast: the card keeps "N test cases in this plan" without "of M".
      })
    return () => {
      cancelled = true
    }
  }, [useServerPaging, projectMismatch, activeProject.id, selectedPlanId, tab])
  const projectCaseCount: number | null = useServerPaging
    ? projectCaseTotal && projectCaseTotal.projectId === activeProject.id && projectCaseTotal.planId === selectedPlanId
      ? projectCaseTotal.total
      : null
    : activeCases.filter((c) => !c.archivedAt).length

  const planRunHistory = useMemo(() => {
    if (!selectedPlan) return []
    return planRunsForPlan(activeRuns, selectedPlan.id).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    )
  }, [selectedPlan, activeRuns])

  // WI-160: Create test plan report — the plan's Active and Closed runs, oldest first (the server re-checks them).
  const [planReportOpen, setPlanReportOpen] = useState(false)
  const [planReportBusy, setPlanReportBusy] = useState(false)
  const [planReportError, setPlanReportError] = useState<string | null>(null)
  const [planReportToast, setPlanReportToast] = useState<{ exportId: string; title: string; note?: string } | null>(null)
  const planReportRuns = useMemo<PlanReportRunOption[]>(() => {
    if (!selectedPlan) return []
    return planRunsForPlan(activeRuns, selectedPlan.id)
      .filter((r) => !r.archivedAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => ({ id: r.id, runKey: r.runKey, title: r.name, caseCount: runSummary(r).total, closed: r.sealed }))
  }, [selectedPlan, activeRuns])
  const dismissPlanReportToast = useCallback(() => setPlanReportToast(null), [])

  async function createPlanReport(options: PlanReportOptions, runIds: string[]) {
    if (!selectedPlan || planReportBusy) return
    setPlanReportBusy(true)
    setPlanReportError(null)
    const timeZone = viewerTimeZone()
    const fileStem = `plan-${selectedPlan.planKey}`
    const scopeLabel = `${selectedPlan.title} (${runIds.length} test run${runIds.length === 1 ? '' : 's'})`
    try {
      let content: string
      try {
        const meta = await generateRealExport(activeProject.id, {
          entry: 'plan',
          format: 'pdf',
          sections: ['summary'],
          scopeLabel,
          fileStem,
          planId: selectedPlan.id,
          runIds,
          reportOptions: options,
          timeZone,
        })
        content = await fetchRealExportContent(activeProject.id, meta.id)
      } catch (err) {
        setPlanReportError(reportErrorMessage(err))
        return
      }
      const id = newId('export')
      const { sizeBytes } = registerExportBlob(id, content, 'html')
      recordExport({
        id,
        projectId: activeProject.id,
        fileName: `${fileStem}-report.html`,
        formatChoice: 'pdf',
        artifactKind: 'html',
        scopeLabel,
        sections: ['summary'],
        createdAt: new Date().toISOString(),
        sizeBytes,
        regen: { entry: 'plan', planId: selectedPlan.id, runIds, reportOptions: options, timeZone },
      })
      setPlanReportOpen(false)
      setPlanReportToast({ exportId: id, title: selectedPlan.title })
      const how = await printReport(content)
      if (how === 'opened') {
        setPlanReportToast((t) => (t && t.exportId === id ? { ...t, note: "Use your browser's Print to save it as PDF." } : t))
      }
    } finally {
      setPlanReportBusy(false)
    }
  }

  const adminUserNames = useMemo(
    () => uniqueValues([...userDirectoryById.values()]),
    [userDirectoryById],
  )

  // WI-106: the creator's name and active flag come from the plan read (looked up by id, so a deactivated
  // author who isn't a project member is named); "Unknown user" only when the user row is gone.
  const createdByName = selectedPlan?.createdBy ? selectedPlan.createdByName ?? 'Unknown user' : 'Unknown user'
  const createdByInactive = selectedPlan?.createdByIsActive === false

  const queries = pendingQueries ?? selectedPlan?.queries ?? []

  useEffect(() => {
    if (!selectedPlan || !activeProject.id) {
      setServerResolution(null)
      setResolveFailed(false)
      return
    }
    let cancelled = false
    const handle = window.setTimeout(() => {
      previewRealPlanQueries(activeProject.id, queries)
        .then((res) => {
          if (!cancelled) {
            setServerResolution(res)
            setResolveFailed(false)
          }
        })
        .catch(() => {
          if (!cancelled) setResolveFailed(true)
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(handle)
    }
  }, [selectedPlan, activeProject.id, queries])

  const casesById = useMemo(() => new Map(activeCases.map((c) => [c.id, c])), [activeCases])

  function casesFromIds(ids: string[]): Case[] {
    return ids.map((id) => casesById.get(id)).filter((c): c is Case => c != null)
  }

  const queryResolvedCases = useMemo(() => {
    if (!selectedPlan) return {}
    if (serverResolution && !resolveFailed) {
      const result: Record<string, Case[]> = {}
      for (const q of queries) {
        result[q.id] = casesFromIds(serverResolution.byQueryId[q.id] ?? [])
      }
      return result
    }
    const fakePlan = { ...selectedPlan, queries }
    const result: Record<string, Case[]> = {}
    for (const q of queries) {
      result[q.id] = resolvePlanCases({ ...fakePlan, queries: [q] }, activeCases, activeFolders)
    }
    return result
  }, [selectedPlan, queries, activeCases, activeFolders, serverResolution, resolveFailed, casesById])

  const resolvedCasesAll = useMemo(() => {
    if (!selectedPlan) return []
    if (serverResolution && !resolveFailed) return casesFromIds(serverResolution.caseIds)
    return resolvePlanCases({ ...selectedPlan, queries }, activeCases, activeFolders)
  }, [selectedPlan, queries, activeCases, activeFolders, serverResolution, resolveFailed, casesById])

  const commitQueries = useCallback(
    (next: TestQuery[]) => {
      if (!canEditPlans) return
      setPendingQueries(next)
      if (selectedPlan) updatePlan(selectedPlan.id, { queries: next })
    },
    [selectedPlan, updatePlan, canEditPlans],
  )

  const openRuns = selectedPlan
    ? planRunsForPlan(activeRuns, selectedPlan.id)
        .filter((r) => !r.sealed && !r.archivedAt)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : []
  const openRun = openRuns[0]

  useEffect(() => {
    setPendingQueries(null)
    setStaticSearch({})
    setPlanMaximized(false)
    setTreeOpen(false)
  }, [selectedPlan?.id])

  // plan-tree-picker task-03 (N-BUG-25): on a real project, once the server preview answered, the cards' Static lists,
  // the header and the table read the server's ids (rows by id), never the browser's loaded cases.
  const serverPreview = useServerPaging && !projectMismatch && serverResolution && !resolveFailed ? serverResolution : null
  const treeProjectId = useServerPaging && !projectMismatch ? activeProject.id : undefined

  useEffect(() => {
    if (projectMismatch) return
    if (planKeyFromUrl && !selectedPlan && planLookupDone) {
      router.replace(planPath(activeProject.key))
    }
  }, [projectMismatch, planKeyFromUrl, selectedPlan, planLookupDone, activeProject.key, router])

  useEffect(() => {
    if (!moreMenuOpen && !rowMenuOpen && !addQueryMenuOpen) return
    function onClick(e: MouseEvent) {
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false)
      }
      if (rowMenuOpen && rowMenuRef.current && !rowMenuRef.current.contains(e.target as Node)) {
        setRowMenuOpen(null)
        setRowMenuPos(null)
      }
      if (
        addQueryMenuOpen &&
        addQueryRef.current &&
        !addQueryRef.current.contains(e.target as Node)
      ) {
        setAddQueryMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [moreMenuOpen, rowMenuOpen, addQueryMenuOpen])

  const navigateToPlan = useCallback(
    (plan: TestPlan) => {
      router.push(planPath(activeProject.key, plan.planKey))
    },
    [router, activeProject.key],
  )

  const navigateToPlansList = useCallback(() => {
    router.push(planPath(activeProject.key))
  }, [router, activeProject.key])

  const [deletePlanTarget, setDeletePlanTarget] = useState<TestPlan | null>(null)
  const [archivePlanTarget, setArchivePlanTarget] = useState<TestPlan | null>(null)

  const handleDeletePlan = useCallback((plan: TestPlan) => {
    setDeletePlanTarget(plan)
  }, [])

  const handleArchivePlan = useCallback((plan: TestPlan) => {
    setArchivePlanTarget(plan)
  }, [])

  const handleDuplicatePlan = useCallback(
    (planId: string) => {
      void duplicatePlan(planId).then((result) => {
        if (result) router.push(planPath(activeProject.key, result.planKey))
      })
    },
    [duplicatePlan, router, activeProject.key],
  )

  const openEditModal = useCallback((plan: TestPlan) => {
    setEditTitle(plan.title)
    setEditDesc(plan.description ?? '')
    setEditPlanOpen(true)
    setRowMenuOpen(null)
    setMoreMenuOpen(false)
  }, [])

  const openSpawnModal = useCallback(() => {
    if (!selectedPlan || !canSpawnRun) return
    const dateStr = new Date().toLocaleDateString('en-US', {
      month: 'numeric',
      day: 'numeric',
      year: 'numeric',
    })
    setSpawnRunName(`${selectedPlan.title} ${dateStr}`)
    setSpawnRunDesc('')
    setSpawnRunOpen(true)
  }, [selectedPlan, canSpawnRun])

  const handleCreatePlan = useCallback(() => {
    const title = createPlanTitle.trim()
    if (!title) return
    void addPlan(title, createPlanDesc.trim() || undefined).then((result) => {
      if (!result) return
      setCreatePlanTitle('')
      setCreatePlanDesc('')
      setCreatePlanOpen(false)
      router.push(planPath(activeProject.key, result.planKey))
    })
  }, [createPlanTitle, createPlanDesc, addPlan, router, activeProject.key])

  const handleEditPlan = useCallback(() => {
    if (!selectedPlan || !editTitle.trim()) return
    updatePlan(selectedPlan.id, {
      title: editTitle.trim(),
      description: editDesc.trim() || undefined,
    })
    setEditPlanOpen(false)
  }, [selectedPlan, editTitle, editDesc, updatePlan])

  const handleSpawnRun = useCallback(() => {
    if (!selectedPlan || !spawnRunName.trim()) return
    void spawnRunFromPlan(
      selectedPlan.id,
      spawnRunName.trim(),
      spawnRunDesc.trim() || undefined,
    ).then((result) => {
      if (result) {
        setSpawnRunOpen(false)
        router.push(testRunPath(activeProject.key, result.runKey))
      }
    })
  }, [selectedPlan, spawnRunName, spawnRunDesc, spawnRunFromPlan, router, activeProject.key])

  const scheduleModalEl = scheduleModal ? (
    <SchedulePlanModal
      open
      plan={scheduleModal.plan}
      editSchedule={scheduleModal.edit}
      onClose={() => setScheduleModal(null)}
    />
  ) : null

  const closeCreatePlan = useCallback(() => {
    setCreatePlanOpen(false)
    setCreatePlanTitle('')
    setCreatePlanDesc('')
  }, [])
  const closeEditPlan = useCallback(() => setEditPlanOpen(false), [])
  const editPlanGuardId = 'plans-edit-plan-dialog'
  const editPlanDirty = editPlanOpen && !!selectedPlan
    && (editTitle !== selectedPlan.title || editDesc !== (selectedPlan.description ?? ''))
  useUnsavedGuard({
    id: editPlanGuardId,
    label: 'Edit test plan',
    dirty: editPlanDirty,
  })
  const guardedCloseEditPlan = useGuardedClose(closeEditPlan, editPlanGuardId)
  const closeSpawnRun = useCallback(() => setSpawnRunOpen(false), [])

  const createPlanDialog = useDialog({ open: createPlanOpen, onClose: closeCreatePlan, resizable: true })
  const editPlanDialog = useDialog({ open: editPlanOpen && !!selectedPlan, onClose: guardedCloseEditPlan, resizable: true })
  const spawnRunDialog = useDialog({
    open: spawnRunOpen && !!selectedPlan,
    onClose: closeSpawnRun,
    resizable: true,
  })

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'plans', 'Test plans', selectedPlan?.planKey)}
        searchPlaceholder="Search plans…"
        searchWidth={200}
      />

      <div className={`pl-lay${planMaximized ? ' pl-maximized' : ''}`}>
        <div className="pl-list-pane">
          <div className="pl-list-hd">
            <i
              className={`ti ${recycleBinView ? 'ti-trash' : archivedView ? 'ti-archive' : 'ti-clipboard-list'}`}
              style={{ fontSize: 17, color: 'var(--text3)' }}
            />
            <span className="pl-list-title">
              {recycleBinView ? 'Recycle Bin' : archivedView ? 'Archived' : 'Plans'}
            </span>
            <span className="pl-cpill">
              {recycleBinView
                ? planRecycleBinRows.length
                : useServerPaging && serverKnownTotal == null
                  ? `${totalPlans}+`
                  : totalPlans}
            </span>
            <span className="pl-list-hd-spacer" />
            {!recycleBinView && !archivedView ? (
              <button
                type="button"
                className="btn btn-p btn-xs"
                onClick={() => {
                  if (canCreatePlans) setCreatePlanOpen(true)
                }}
                aria-disabled={!canCreatePlans}
                title={canCreatePlans ? undefined : roleBlockedTitle(roleRead, "Your role can't create test plans.")}
                style={!canCreatePlans ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
              >
                <i className="ti ti-plus" style={{ fontSize: 11 }} /> New plan
              </button>
            ) : null}
          </div>
          {recycleBinView ? null : (
          <div className="pl-list-search">
            <input
              type="text"
              placeholder="Filter plans…"
              value={listSearch}
              onChange={(e) => setListSearch(e.target.value)}
            />
          </div>
          )}
          <div className="pl-list-body">
            {recycleBinView ? (
              <RecycleBinView
                rows={planRecycleBinRows}
                kind="plan"
                canPurge={canPurgePlans}
                canRestore={canEditPlans}
                resetKey={`plans:${recycleBinView ? '1' : '0'}:${listSearch}:${activeProject.id}`}
                nameColumn="Plan"
                layout="list"
                emptyCopy="Recycle Bin is empty. Deleted plans appear here and can be restored."
                restoreEnabledTitle="Restore this plan. It returns to whatever status it had before recycle."
                onAfterChange={() => {
                  setCurrentPage(1)
                  setPlansListEpoch((n) => n + 1)
                }}
              />
            ) : null}
            {recycleBinView ? null : displayedPlans.length === 0 ? (
              activeProjectDataLoading || pageLoading ? (
                <ScreenLoading label="Loading plans…" />
              ) : (
                <div className="pl-empty-list">
                  {totalPlans === 0 && !serverHasMore
                    ? archivedView
                      ? 'No archived plans.'
                      : 'No test plans yet.'
                    : 'No plans match your search.'}
                </div>
              )
            ) : (
              displayedPlans.map((plan) => (
                <div
                  key={plan.id}
                  role="button"
                  tabIndex={0}
                  className={`pl-item${selectedPlan?.id === plan.id ? ' on' : ''}`}
                  onClick={() => navigateToPlan(plan)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      navigateToPlan(plan)
                    }
                  }}
                >
                  <div className="k">{plan.planKey}</div>
                  <div className="t">{plan.title}</div>
                  <div className="m">
                    <span>{planRunStats[plan.id]?.openRunCount ?? openRunCount(activeRuns, plan.id)} active</span>
                    <span>
                      Last:{' '}
                      {(() => {
                        const lastAt = planRunStats[plan.id]?.lastRunAt
                        if (lastAt) return formatRelativeTime(lastAt)
                        const lr = lastRunForPlan(activeRuns, plan.id)
                        return lr ? formatRelativeTime(lr.createdAt) : '—'
                      })()}
                    </span>
                  </div>
                  {canEditPlans || canCreatePlans || canDeletePlans ? (
                  <div className="pl-item-actions">
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: '2px 6px', fontSize: 11 }}
                      onClick={(e) => {
                        e.stopPropagation()
                        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                        if (rowMenuOpen === plan.id) {
                          setRowMenuOpen(null)
                          setRowMenuPos(null)
                        } else {
                          setRowMenuOpen(plan.id)
                          setRowMenuPos({ x: rect.right, y: rect.bottom + 4 })
                        }
                      }}
                    >
                      <i className="ti ti-dots" />
                    </button>
                  </div>
                  ) : null}
                  {rowMenuOpen === plan.id && rowMenuPos ? (
                    <div
                      ref={rowMenuRef}
                      className="ctx-menu"
                      style={{
                        position: 'fixed',
                        top: rowMenuPos.y,
                        left: rowMenuPos.x - 160,
                        zIndex: 1000,
                        width: 160,
                      }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {canEditPlans ? (
                        <button type="button" className="ctx-item" onClick={() => openEditModal(plan)}>
                          <i className="ti ti-edit" /> Edit
                        </button>
                      ) : null}
                      {canCreatePlans ? (
                        <button
                          type="button"
                          className="ctx-item"
                          onClick={() => {
                            setRowMenuOpen(null)
                            setRowMenuPos(null)
                            handleDuplicatePlan(plan.id)
                          }}
                        >
                          <i className="ti ti-copy" /> Duplicate
                        </button>
                      ) : null}
                      {(canEditPlans || canCreatePlans) && (canEditPlans || canDeletePlans) ? (
                        <div className="ctx-sep" />
                      ) : null}
                      {!canEditPlans ? null : plan.status === 'archived' ? (
                        <button
                          type="button"
                          className="ctx-item"
                          onClick={() => {
                            setRowMenuOpen(null)
                            setRowMenuPos(null)
                            setArchivedView(false)
                            unarchivePlan(plan.id)
                            setPlansListEpoch((n) => n + 1)
                          }}
                        >
                          <i className="ti ti-archive-off" /> Unarchive
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ctx-item"
                          onClick={() => {
                            setRowMenuOpen(null)
                            setRowMenuPos(null)
                            handleArchivePlan(plan)
                          }}
                        >
                          <i className="ti ti-archive" /> Archive
                        </button>
                      )}
                      {canDeletePlans ? (
                        <button
                          type="button"
                          className="ctx-item ctx-item-danger"
                          onClick={() => {
                            setRowMenuOpen(null)
                            setRowMenuPos(null)
                            handleDeletePlan(plan)
                          }}
                        >
                          <i className="ti ti-trash" /> Delete
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
          <div className="pl-list-foot">
          {!recycleBinView && (totalPlans > 0 || serverHasMore) ? (
            <ListPager
              className="pl-list-pager"
              page={safePage}
              pageSize={pageSizeNum}
              rowCount={displayedPlans.length}
              total={useServerPaging ? serverKnownTotal : totalPlans}
              hasNext={useServerPaging ? serverHasMore : safePage < localTotalPages}
              onPage={setCurrentPage}
              onPageSize={(size) => {
                setPageSize(size)
                setCurrentPage(1)
              }}
            />
          ) : null}
          <div className="pl-list-foot-actions">
            <button
              type="button"
              className={`btn btn-xs${archivedView ? ' on' : ''}`}
              onClick={() => {
                if (archivedView) {
                  setArchivedView(false)
                  setCurrentPage(1)
                  setPlansListEpoch((n) => n + 1)
                  return
                }
                setRecycleBinView(false)
                window.sessionStorage.removeItem(PLAN_BIN_KEY)
                setArchivedView(true)
                setCurrentPage(1)
                setPlansListEpoch((n) => n + 1)
                navigateToPlansList()
              }}
              title={archivedView ? 'Back to plans' : 'Archived plans'}
              aria-label="Archived plans"
            >
              <i className="ti ti-archive" style={{ fontSize: 11 }} aria-hidden /> <span className="pl-foot-label">Archived</span>
            </button>
            <button
              type="button"
              className={`btn btn-xs${recycleBinView ? ' on' : ''}`}
              onClick={() => {
                if (recycleBinView) {
                  window.sessionStorage.removeItem(PLAN_BIN_KEY)
                  setRecycleBinView(false)
                  setPlansListEpoch((n) => n + 1)
                  return
                }
                setArchivedView(false)
                window.sessionStorage.setItem(PLAN_BIN_KEY, '1')
                setRecycleBinView(true)
                navigateToPlansList()
              }}
              title={recycleBinView ? 'Back to plans' : 'Recycle Bin'}
              aria-label="Recycle Bin"
            >
              <i className="ti ti-trash" style={{ fontSize: 11 }} aria-hidden /> <span className="pl-foot-label">Recycle Bin</span>
            </button>
          </div>
          </div>
          <ScheduledRunsPanel onEdit={(s) => setScheduleModal({ plan: null, edit: s })} />
        </div>

        <div className="resizer-v" data-resize="plan-list" data-min="350" data-max="560" />

        <div className="pl-detail">
          {recycleBinView ? (
            <div className="pl-no-selection">
              Recycle Bin — restore a plan to return it to the list at its prior status.
            </div>
          ) : archivedView && !selectedPlan ? (
            <div className="pl-no-selection">
              Archived — plans stay here until you unarchive them. They cannot spawn runs.
            </div>
          ) : !selectedPlan ? (
            <div className="pl-no-selection">Select a plan to view details</div>
          ) : (
            <>
              <div className="pl-detail-hd">
                <div className="pl-detail-top">
                  <div className="pl-detail-intro">
                    <span className="pl-detail-id">{selectedPlan.planKey}</span>
                    <h2 className="pl-detail-name">{selectedPlan.title}</h2>
                    <div className="pl-detail-meta-line">
                      Created by <UserNameDisplay
                        name={createdByName}
                        inactive={createdByInactive}
                      /> · Created {formatAuditTimestamp(selectedPlan.createdAt)}
                      {selectedPlan.description ? ` · ${selectedPlan.description}` : ''}
                    </div>
                  </div>
                  <div className="pl-detail-actions">
                    <button
                      type="button"
                      className="pl-iconbtn"
                      title={planMaximized ? 'Restore panel width' : 'Maximize panel'}
                      onClick={() => setPlanMaximized((v) => !v)}
                    >
                      <i
                        className={`ti ${planMaximized ? 'ti-arrows-minimize' : 'ti-arrows-maximize'}`}
                        style={{ fontSize: 15 }}
                      />
                    </button>
                    <button
                      type="button"
                      className="btn btn-p btn-sm"
                      disabled={selectedPlan.status === 'archived'}
                      title={
                        selectedPlan.status === 'archived'
                          ? 'Archived plans cannot spawn runs. Unarchive the plan first.'
                          : spawnRunBlocked
                      }
                      onClick={openSpawnModal}
                      aria-disabled={!canSpawnRun}
                      style={!canSpawnRun ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                    >
                      <i className="ti ti-player-play" style={{ fontSize: 12 }} /> Create test run
                    </button>
                    <button
                      type="button"
                      className="btn btn-neutral btn-sm"
                      onClick={() => {
                        if (canEditPlans) openEditModal(selectedPlan)
                      }}
                      aria-disabled={!canEditPlans}
                      title={canEditPlans ? undefined : roleBlockedTitle(roleRead, "Your role can't edit test plans.")}
                      style={!canEditPlans ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                    >
                      <i className="ti ti-edit" style={{ fontSize: 12 }} /> Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-neutral btn-sm"
                      title={planReportRuns.length === 0 ? 'This plan has no test runs yet' : 'Create report'}
                      aria-label="Create report"
                      disabled={planReportRuns.length === 0}
                      onClick={() => {
                        setPlanReportError(null)
                        setPlanReportOpen(true)
                      }}
                    >
                      <i className="ti ti-report-analytics" style={{ fontSize: 14 }} />
                    </button>
                    {canCreatePlans || canSchedulePlan || canEditPlans || canDeletePlans ? (
                    <div style={{ position: 'relative' }} ref={moreMenuRef}>
                      <button
                        type="button"
                        className="btn btn-neutral btn-sm"
                        onClick={() => setMoreMenuOpen((v) => !v)}
                      >
                        More…
                      </button>
                    {moreMenuOpen ? (
                      <div
                        className="ctx-menu"
                        style={{
                          position: 'absolute',
                          top: '100%',
                          right: 0,
                          marginTop: 4,
                          zIndex: 100,
                          width: 160,
                        }}
                      >
                        {canCreatePlans ? (
                          <button
                            type="button"
                            className="ctx-item"
                            onClick={() => {
                              setMoreMenuOpen(false)
                              handleDuplicatePlan(selectedPlan.id)
                            }}
                          >
                            <i className="ti ti-copy" /> Duplicate
                          </button>
                        ) : null}
                        {canSchedulePlan ? (
                          <button
                            type="button"
                            className="ctx-item"
                            onClick={() => {
                              setMoreMenuOpen(false)
                              setScheduleModal({ plan: selectedPlan, edit: null })
                            }}
                          >
                            <i className="ti ti-clock-play" /> Schedule this plan…
                          </button>
                        ) : null}
                        {(canCreatePlans || canSchedulePlan) && (canEditPlans || canDeletePlans) ? (
                          <div className="ctx-sep" />
                        ) : null}
                        {!canEditPlans ? null : selectedPlan.status === 'archived' ? (
                          <button
                            type="button"
                            className="ctx-item"
                            onClick={() => {
                              setMoreMenuOpen(false)
                              setArchivedView(false)
                              unarchivePlan(selectedPlan.id)
                              setPlansListEpoch((n) => n + 1)
                            }}
                          >
                            <i className="ti ti-archive-off" /> Unarchive
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="ctx-item"
                            onClick={() => {
                              setMoreMenuOpen(false)
                              handleArchivePlan(selectedPlan)
                            }}
                          >
                            <i className="ti ti-archive" /> Archive
                          </button>
                        )}
                        {canDeletePlans ? (
                          <button
                            type="button"
                            className="ctx-item ctx-item-danger"
                            onClick={() => {
                              setMoreMenuOpen(false)
                              handleDeletePlan(selectedPlan)
                            }}
                          >
                            <i className="ti ti-trash" /> Delete
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    </div>
                    ) : null}
                  </div>
                </div>
                <div className="pl-dtabs" role="tablist">
                  {(['overview', 'testcases'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      role="tab"
                      className={`pl-dtab${tab === t ? ' on' : ''}`}
                      aria-selected={tab === t}
                      onClick={() => setTab(t)}
                    >
                      {t === 'overview' ? 'Overview' : 'Test cases'}
                      {t === 'testcases' ? <span className="n">{planCaseCount}</span> : null}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pl-detail-body">
                {tab === 'overview' ? (
                  <>
                    <button
                      type="button"
                      className="pl-summary-toggle"
                      aria-expanded={summaryExpanded}
                      aria-controls="plan-summary-cards"
                      onClick={() => updateUiPrefs({ planSummaryExpanded: !summaryExpanded })}
                    >
                      <i className={`ti ${summaryExpanded ? 'ti-chevron-down' : 'ti-chevron-right'}`} aria-hidden />
                      Summary
                    </button>
                    <div className="pl-overview-cards" id="plan-summary-cards" hidden={!summaryExpanded}>
                      <div className="pl-ov-card">
                        <div className="pl-ov-card-hd">
                          <i className="ti ti-info-circle" style={{ fontSize: 15, color: 'var(--text3)' }} />
                          Test plan details
                        </div>
                        <div className="pl-ov-row">
                          <label>Created by</label>
                          <span>
                            <UserNameDisplay
                              name={createdByName}
                              inactive={createdByInactive}
                            />
                          </span>
                        </div>
                        <div className="pl-ov-row">
                          <label>Created at</label>
                          <span title={formatAuditTimestampTitle(selectedPlan.createdAt)}>
                            {formatAuditTimestamp(selectedPlan.createdAt)}
                          </span>
                        </div>
                        <div className="pl-ov-row">
                          <label>Case count</label>
                          <span>{planCaseCount}</span>
                        </div>
                        <div className="pl-ov-row">
                          <label>Linked runs</label>
                          <span>{planRunHistory.length}</span>
                        </div>
                      </div>

                      <div className="pl-ov-card pl-open-runs-card">
                        <div className="pl-ov-card-hd">
                          <i className="ti ti-player-play" style={{ fontSize: 15, color: 'var(--text3)' }} />
                          Active test runs
                          {openRuns.length > 0 ? (
                            <span className="pnl-ct" style={{ marginLeft: 6 }}>{openRuns.length}</span>
                          ) : null}
                        </div>
                        <div className="pl-open-run">
                          {openRuns.length > 0 ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                              {openRuns.map((r) => (
                                <div key={r.id}>
                                  <Link
                                    className="pl-open-run-key"
                                    href={testRunPath(activeProject.key, r.runKey)}
                                  >
                                    {canonicalRunRef(r.runKey)}
                                  </Link>
                                  <div className="pl-open-run-name">{r.name}</div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-p btn-sm"
                              onClick={openSpawnModal}
                              aria-disabled={!canSpawnRun}
                              title={spawnRunBlocked}
                              style={!canSpawnRun ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                            >
                              <i className="ti ti-plus" style={{ fontSize: 12 }} /> Create test run
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="pl-ov-card">
                        <div className="pl-ov-card-hd">
                          <i className="ti ti-chart-donut" style={{ fontSize: 15, color: 'var(--text3)' }} />
                          Test case coverage
                        </div>
                        <div className="pl-coverage-donut">
                          <RunDonut
                            pass={planCaseCount}
                            fail={0}
                            blocked={0}
                            notrun={projectCaseCount === null ? 0 : Math.max(0, projectCaseCount - planCaseCount)}
                            notrunColor="var(--border2)"
                            size={68}
                            interactive={false}
                            showCompleteLabel={false}
                          />
                          <div className="pl-donut-label">
                            {projectCaseCount === null
                              ? `${planCaseCount} test cases in this plan`
                              : `${planCaseCount} of ${projectCaseCount} test cases in this project`}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="pl-gl-table pl-run-history">
                      <div className="pl-toolbar">
                        <i className="ti ti-history" style={{ fontSize: 15, color: 'var(--text3)' }} />
                        <h3>Run history</h3>
                      </div>
                      {planRunHistory.length === 0 ? (
                        <div className="pl-run-history-scroll">
                          <div className="pl-empty">No test runs created from this plan yet.</div>
                        </div>
                      ) : (
                        <div className="pl-run-history-scroll">
                          <table>
                            <thead>
                              <tr>
                                <th style={{ width: 64 }}>ID</th>
                                <th>Title</th>
                                <th style={{ width: 190 }}>Results</th>
                                <th style={{ width: 120 }}>Owner</th>
                                <th style={{ width: 100 }}>Created</th>
                                <th style={{ width: 100 }}>Closed</th>
                              </tr>
                            </thead>
                            <tbody>
                              {planRunHistory.map((run) => (
                                <tr key={run.id}>
                                  <td>
                                    <Link
                                      className="pl-run-key"
                                      href={testRunPath(activeProject.key, run.runKey)}
                                    >
                                      {canonicalRunRef(run.runKey)}
                                    </Link>
                                  </td>
                                  <td>{run.name}</td>
                                  <td
                                    onMouseEnter={(e) => {
                                      if (runBarHideTimer.current) clearTimeout(runBarHideTimer.current)
                                      setRunBarTooltip({ run, x: e.clientX + 6, y: e.clientY + 6 })
                                    }}
                                    onMouseLeave={() => {
                                      runBarHideTimer.current = setTimeout(() => setRunBarTooltip(null), 300)
                                    }}
                                  >
                                    {(() => {
                                      const summary = runSummary(run)
                                      return (
                                        <RunResultBar
                                          passed={summary.passed}
                                          failed={summary.failed}
                                          blocked={summary.blocked}
                                          skipped={summary.skipped}
                                          notRun={summary.notRun}
                                          total={summary.total}
                                        />
                                      )
                                    })()}
                                  </td>
                                  <td style={{ fontSize: 12, color: 'var(--text3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {run.assignees && run.assignees.length > 0
                                      ? run.assignees.map((a) => a.name).join(', ')
                                      : '—'}
                                  </td>
                                  <td style={{ fontSize: 12, color: 'var(--text3)', whiteSpace: 'nowrap' }}>
                                    {formatRelativeTime(run.createdAt)}
                                  </td>
                                  <td style={{ fontSize: 12, color: 'var(--text3)', whiteSpace: 'nowrap' }}>
                                    {run.sealed
                                      ? formatRelativeTime(run.archivedAt ?? run.createdAt)
                                      : '—'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="pl-tc-lay">
                    <div className="pl-tc-queries">
                      {/* BUG-268: read-only without testPlans.edit; disabling the fieldset disables every control in it. */}
                      {casesPending ? (
                        <div role="status" style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 8 }}>
                          Loading this plan&apos;s cases…
                        </div>
                      ) : null}
                      <fieldset
                        disabled={!canEditPlans || casesPending}
                        title={canEditPlans ? undefined : 'You need permission to edit test plans to change its queries.'}
                        style={{
                          border: 0,
                          padding: 0,
                          margin: 0,
                          minWidth: 0,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 0,
                          // BUG-289: the screen's gated look, as on its other write controls (BUG-301: also while loading).
                          ...(!canEditPlans || casesPending ? { opacity: 0.55, cursor: 'not-allowed' } : {}),
                        }}
                      >
                      {queries.map((q) => (
                        <QueryGroupCard
                          key={q.id}
                          query={q}
                          resolvedCount={
                            // BUG-301: the server's count for the group when the preview answered (its list stops at
                            // 1,000 and the browser has only its loaded cases); else the client's (demo, a failed preview).
                            serverResolution && !resolveFailed && serverResolution.countsByQueryId?.[q.id] !== undefined
                              ? serverResolution.countsByQueryId[q.id]!
                              : (queryResolvedCases[q.id]?.length ?? 0)
                          }
                          activeCases={activeCases}
                          userNames={adminUserNames}
                          activeFolders={activeFolders}
                          staticSearch={staticSearch[q.id] ?? ''}
                          onStaticSearch={(v) =>
                            setStaticSearch((prev) => ({ ...prev, [q.id]: v }))
                          }
                          onUpdate={(patch) => {
                            commitQueries(
                              queries.map((x) => (x.id === q.id ? { ...x, ...patch } : x)),
                            )
                          }}
                          onRemove={() => {
                            commitQueries(queries.filter((x) => x.id !== q.id))
                          }}
                          serverProjectId={treeProjectId}
                          onEditInTree={treeProjectId ? () => setTreeOpen(true) : undefined}
                        />
                      ))}

                      {treeProjectId ? (
                        <button type="button" className="pl-add-query pl-select-tree" onClick={() => setTreeOpen(true)}>
                          <i className="ti ti-list-tree" /> Select cases and folders…
                        </button>
                      ) : null}
                      <div style={{ position: 'relative' }} ref={addQueryRef}>
                        <button
                          type="button"
                          className="pl-add-query"
                          onClick={() => setAddQueryMenuOpen((v) => !v)}
                        >
                          <i className="ti ti-plus" /> Add query group
                        </button>
                        {addQueryMenuOpen ? (
                          <div className="pl-add-query-menu">
                            {[
                              {
                                type: 'condition' as const,
                                icon: 'ti-filter',
                                title: 'Condition query',
                                desc: 'Filter cases by field, operator, and value',
                              },
                              {
                                type: 'folder' as const,
                                icon: 'ti-folder',
                                title: 'Folder query',
                                desc: 'Include all cases in selected folders',
                              },
                              {
                                type: 'static' as const,
                                icon: 'ti-checklist',
                                title: 'Static selection',
                                desc: 'Hand-pick individual test cases',
                              },
                            ].map(({ type, icon, title, desc }) => (
                              <button
                                key={type}
                                type="button"
                                className="pl-add-query-menu-item"
                                onClick={() => {
                                  const newQuery: TestQuery = {
                                    id: newId('tq'),
                                    title,
                                    type,
                                    ...(type === 'condition'
                                      ? {
                                          conditions: [
                                            { field: 'priority', operator: 'equals', value: '' },
                                          ],
                                        }
                                      : {}),
                                    ...(type === 'folder' ? { folderIds: [] } : {}),
                                    ...(type === 'static' ? { caseIds: [] } : {}),
                                  }
                                  commitQueries([...queries, newQuery])
                                  setAddQueryMenuOpen(false)
                                }}
                              >
                                <i className={`ti ${icon} pl-aqm-icon`} />
                                <div className="pl-aqm-body">
                                  <div className="pl-aqm-title">{title}</div>
                                  <div className="pl-aqm-desc">{desc}</div>
                                </div>
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                      </fieldset>
                      {treeProjectId ? (
                        <PlanCasePickerModal
                          open={treeOpen && canEditPlans && !casesPending}
                          projectId={treeProjectId}
                          queries={queries}
                          countsByQueryId={serverPreview?.countsByQueryId}
                          onApply={commitQueries}
                          onClose={() => setTreeOpen(false)}
                        />
                      ) : null}
                    </div>

                    <div className="pl-tc-resolved">
                      <div className="pl-resolved-hd">
                      <i className="ti ti-list-check" style={{ fontSize: 16, color: 'var(--text3)' }} />
                      Resolved test cases
                      <span className="pl-resolved-count">
                        {serverPreview
                          ? (() => {
                              const n = serverPreview.total ?? serverPreview.caseIds.length
                              return `${n.toLocaleString('en-US')} case${n === 1 ? '' : 's'}`
                            })()
                          : `${resolvedCasesAll.length} shown`}
                      </span>
                    </div>
                    <div className="pl-gl-table">
                      {serverPreview ? (
                        <ResolvedServerTable
                          key={`${activeProject.id}:${selectedPlan.id}`}
                          projectId={activeProject.id}
                          resolution={serverPreview}
                          queries={queries}
                        />
                      ) : resolvedCasesAll.length === 0 ? (
                        <div className="pl-resolved-empty">
                          No test cases match the current query groups.
                        </div>
                      ) : (
                        <table>
                          <thead>
                            <tr>
                              <th style={{ width: 70 }}>Key</th>
                              <th>Title</th>
                              <th style={{ width: 84 }}>Priority</th>
                              <th style={{ width: 140 }}>Source</th>
                            </tr>
                          </thead>
                          <tbody>
                            {resolvedCasesAll.map((c) => {
                              const sourceQuery = queries.find((q) =>
                                queryResolvedCases[q.id]?.some((rc) => rc.id === c.id),
                              )
                              return (
                                <tr key={c.id}>
                                  <td>
                                    <span className="pl-resolved-case-key">
                                      {c.caseKey ?? c.id}
                                    </span>
                                  </td>
                                  <td>{c.title}</td>
                                  <td>
                                    <span className={PRIORITY_CLASS[c.priority]}>{c.priority}</span>
                                  </td>
                                  <td>
                                    <span className="pl-tagp pl-resolved-source">
                                      {sourceQuery?.title ?? '—'}
                                    </span>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      )}
                    </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {runBarTooltip ? (
        <div
          className="pl-run-bar-popup"
          style={{
            position: 'fixed',
            top: runBarTooltip.y,
            left: runBarTooltip.x,
            zIndex: 300,
          }}
          onMouseEnter={() => {
            if (runBarHideTimer.current) clearTimeout(runBarHideTimer.current)
          }}
          onMouseLeave={() => {
            runBarHideTimer.current = setTimeout(() => setRunBarTooltip(null), 300)
          }}
        >
          {(() => {
            const s = runSummary(runBarTooltip.run)
            return (
              <RunStatusInfographic
                pass={s.passed}
                fail={s.failed}
                blocked={s.blocked}
                notrun={s.notRun}
                skipped={s.skipped}
                size={92}
                compact
                interactive
                showCompleteLabel
              />
            )
          })()}
        </div>
      ) : null}

      {createPlanOpen ? (
        <div className="modal-backdrop" {...createPlanDialog.getBackdropProps()}>
          <div
            className="create-dialog"
            style={createPlanDialog.dialogStyle}
            {...createPlanDialog.getDialogProps()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) {
                e.preventDefault()
                handleCreatePlan()
              }
            }}
          >
            <div className="shortcuts-hd" {...createPlanDialog.getHeaderDragProps()}>
              <div className="shortcuts-title" id={createPlanDialog.titleId}>
                New test plan
              </div>
              <div className="dialog-window-actions">
                <button type="button" className="btn" onClick={createPlanDialog.toggleMaximize} aria-label={createPlanDialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
                  <i className={`ti ${createPlanDialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
                </button>
                <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={closeCreatePlan} aria-label="Close">
                  <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
                </button>
              </div>
            </div>
            <div className="create-body">
              <div className="form-field">
                <label htmlFor="create-plan-title">Title</label>
                <input
                  id="create-plan-title"
                  value={createPlanTitle}
                  onChange={(e) => setCreatePlanTitle(e.target.value)}
                  placeholder="e.g. Sprint regression"
                  autoFocus
                />
              </div>
              <div className="form-field">
                <label htmlFor="create-plan-desc">Description</label>
                <textarea
                  id="create-plan-desc"
                  rows={3}
                  value={createPlanDesc}
                  onChange={(e) => setCreatePlanDesc(e.target.value)}
                  placeholder="Optional plan description"
                />
              </div>
            </div>
            <div className="create-foot">
              <button type="button" className="btn" onClick={closeCreatePlan}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-p"
                disabled={!createPlanTitle.trim()}
                onClick={handleCreatePlan}
              >
                Create plan
              </button>
            </div>
            <DialogResizeHandles dialog={createPlanDialog} />
          </div>
        </div>
      ) : null}

      {editPlanOpen && selectedPlan ? (
        <div className="modal-backdrop" {...editPlanDialog.getBackdropProps()}>
          <div
            className="create-dialog"
            style={editPlanDialog.dialogStyle}
            {...editPlanDialog.getDialogProps()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) {
                e.preventDefault()
                handleEditPlan()
              }
            }}
          >
            <div className="shortcuts-hd" {...editPlanDialog.getHeaderDragProps()}>
              <div className="shortcuts-title" id={editPlanDialog.titleId}>
                Edit test plan
              </div>
              <div className="dialog-window-actions">
                <button type="button" className="btn" onClick={editPlanDialog.toggleMaximize} aria-label={editPlanDialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
                  <i className={`ti ${editPlanDialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
                </button>
                <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={guardedCloseEditPlan} aria-label="Close">
                  <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
                </button>
              </div>
            </div>
            <div className="create-body">
              <div className="form-field">
                <label htmlFor="edit-plan-title">Title</label>
                <input
                  id="edit-plan-title"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  autoFocus
                />
              </div>
              <div className="form-field">
                <label htmlFor="edit-plan-desc">Description</label>
                <textarea
                  id="edit-plan-desc"
                  rows={3}
                  value={editDesc}
                  onChange={(e) => setEditDesc(e.target.value)}
                  placeholder="Optional plan description"
                />
              </div>
            </div>
            <div className="create-foot">
              <button type="button" className="btn" onClick={guardedCloseEditPlan}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-p"
                disabled={!editTitle.trim()}
                onClick={handleEditPlan}
              >
                Save changes
              </button>
            </div>
            <DialogResizeHandles dialog={editPlanDialog} />
          </div>
        </div>
      ) : null}

      {spawnRunOpen && selectedPlan ? (
        <div className="modal-backdrop" {...spawnRunDialog.getBackdropProps()}>
          <div
            className="create-dialog"
            style={spawnRunDialog.dialogStyle}
            {...spawnRunDialog.getDialogProps()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) {
                e.preventDefault()
                handleSpawnRun()
              }
            }}
          >
            <div className="shortcuts-hd" {...spawnRunDialog.getHeaderDragProps()}>
              <div className="shortcuts-title" id={spawnRunDialog.titleId}>
                Create test run from plan
              </div>
              <div className="dialog-window-actions">
                <button type="button" className="btn" onClick={spawnRunDialog.toggleMaximize} aria-label={spawnRunDialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
                  <i className={`ti ${spawnRunDialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
                </button>
                <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={closeSpawnRun} aria-label="Close">
                  <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
                </button>
              </div>
            </div>
            <div className="create-body">
              <div className="form-field">
                <label htmlFor="spawn-run-title">Title</label>
                <input
                  id="spawn-run-title"
                  value={spawnRunName}
                  onChange={(e) => setSpawnRunName(e.target.value)}
                  autoFocus
                />
              </div>
              <div className="form-field">
                <label htmlFor="spawn-run-desc">Description</label>
                <textarea
                  id="spawn-run-desc"
                  rows={3}
                  value={spawnRunDesc}
                  onChange={(e) => setSpawnRunDesc(e.target.value)}
                  placeholder="Optional run description"
                />
              </div>
              <div
                style={{
                  fontSize: 11.5,
                  color: 'var(--text3)',
                  background: 'var(--hover)',
                  borderRadius: 4,
                  padding: '6px 10px',
                }}
              >
                The test run will contain {planCaseCount} test cases.
              </div>
            </div>
            <div className="create-foot">
              <button type="button" className="btn" onClick={closeSpawnRun}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-p"
                disabled={!spawnRunName.trim()}
                onClick={handleSpawnRun}
              >
                Create run
              </button>
            </div>
            <DialogResizeHandles dialog={spawnRunDialog} />
          </div>
        </div>
      ) : null}
      {scheduleModalEl}
      <CreatePlanReportDialog
        open={planReportOpen && !!selectedPlan}
        runs={planReportRuns}
        busy={planReportBusy}
        error={planReportError}
        onClose={() => setPlanReportOpen(false)}
        onCreate={(options, runIds) => void createPlanReport(options, runIds)}
      />
      {planReportToast ? (
        <ReportReadyToast
          title={planReportToast.title}
          note={planReportToast.note}
          onPrintAgain={() => {
            void getExportContent(planReportToast.exportId).then((content) => {
              if (content) void printReport(content)
            })
          }}
          onOpenExports={() => {
            setPlanReportToast(null)
            router.push(`${projectPath(activeProject.key, 'reports')}?view=exports`)
          }}
          onDismiss={dismissPlanReportToast}
        />
      ) : null}
      <ConfirmDialog
        open={deletePlanTarget != null}
        title="Delete test plan"
        message={`Delete plan "${deletePlanTarget?.title ?? ''}"? It will move to the Recycle Bin, where it can be restored.`}
        confirmLabel="Delete plan"
        severity="danger"
        onConfirm={() => {
          if (deletePlanTarget) {
            deletePlan(deletePlanTarget.id)
            if (selectedPlan?.id === deletePlanTarget.id) navigateToPlansList()
          }
          setDeletePlanTarget(null)
        }}
        onCancel={() => setDeletePlanTarget(null)}
      />
      <ConfirmDialog
        open={archivePlanTarget != null}
        title="Archive test plan"
        message={`Archive plan "${archivePlanTarget?.title ?? ''}"? It is hidden from the Plans list and kept permanently. You can unarchive it later from Archived.`}
        confirmLabel="Archive"
        severity="warning"
        icon="ti-archive"
        onConfirm={() => {
          if (archivePlanTarget) {
            archivePlan(archivePlanTarget.id)
            setPlansListEpoch((n) => n + 1)
            if (selectedPlan?.id === archivePlanTarget.id) navigateToPlansList()
          }
          setArchivePlanTarget(null)
        }}
        onCancel={() => setArchivePlanTarget(null)}
      />
    </div>
  )
}
