'use client'

import Link from 'next/link'
import { useParams, usePathname, useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useFresh } from '../data/FreshProvider'
import type { Case, DemoRun, ExecStatus, ExecutionLogEntry, ExportFormatChoice } from '../data/demo-model'
import { commentCount, EXEC_STATUS_LABEL, formatRelativeTime, runSummary } from '../data/demo-model'
import { formatAuditTimestamp, formatAuditTimestampTitle } from '../data/format-timestamp'
import { UserNameDisplay } from '../components/UserNameDisplay'
import { resolveActorName, useUserDirectory } from '@/lib/testlane/user-directory'
import { DONUT_CHART_SIZE } from '../data/ui-utils'
import { RunStatusInfographic } from '../components/RunStatusInfographic'
import { CreateRunModal } from '../components/CreateRunModal'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { PromptDialog } from '../components/PromptDialog'
import { AddCasesToRunModal } from '../components/AddCasesToRunModal'
import { EditRunModal } from '../components/EditRunModal'
import { FreshTopbar } from '../components/FreshTopbar'
import { TestRunsTopbar } from '../components/TestRunsTopbar'
import { ExportDrawer, type ExportDrawerContext } from '../components/ExportDrawer'
import { CreateRerunModal, type RerunInclude } from '../components/CreateRerunModal'
import { RichTextView } from '../components/RichTextField'
import { runChainMembers, runChainRootId } from '../data/run-utils'
import { DEFECT_NAMES, RUN_PICKER_LIST } from '../data/seed'
import { PRIORITY_TO_LEGACY } from '../data/demo-model'
import { EXEC_DOT_MAP, EXEC_PILL_LABEL, EXEC_PILL_MAP, PRI_MAP } from '../data/ui-utils'
import { displayAssigneeName, normalizeAssigneeName, TEAM_USERS } from '../data/team-users'
import { isViewerRole } from '../data/rbac'
import { useOpenHelp } from '../hooks/useOpenHelp'
import { parseTestRunCaseKey, parseTestRunKey, slugToCaseKey, testCasePath, testRunCasePath, testRunPath } from '../lib/project-routes'
import { EntityAttachmentsPanel } from '../components/EntityAttachmentsPanel'
import { ScreenLoading } from '../components/ScreenLoading'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { DialogResizeHandles, useDialog } from '../components/useDialog'
import { isRealId } from '@/lib/testlane/case-client'
import { fetchRealProjectMembers, TestlaneApiError, type RealProjectMember } from '@/lib/testlane/project-client'
import { JiraLinkCreatePanel } from '../components/jira/JiraLinkCreatePanel'
import { defectToLinkedRow, LinkedJiraIssuesTable, requirementToLinkedRow } from '../components/LinkedJiraIssuesTable'
import { useUiPreferences, type RunCaseDetailTab } from '../hooks/useUiPreferences'
import { realDefectToLocal } from '@/lib/testlane/defect-client'

type FilterTab = 'all' | ExecStatus
type EdTab = 'details' | 'comments' | 'defects' | 'requirements' | 'history'

const RMB_CLASS: Record<Exclude<ExecStatus, 'Not run'>, string> = {
  Passed: 'rmb-p',
  Failed: 'rmb-f',
  Blocked: 'rmb-b',
  Skipped: 'rmb-s',
}

const RMB_LABEL: Record<Exclude<ExecStatus, 'Not run'>, string> = {
  Passed: 'Pass',
  Failed: 'Fail',
  Blocked: 'Blocked',
  Skipped: 'Skipped',
}

const RMB_ICON: Record<Exclude<ExecStatus, 'Not run'>, string> = {
  Passed: 'ti-circle-check',
  Failed: 'ti-circle-x',
  Blocked: 'ti-hand-stop',
  Skipped: 'ti-player-skip-forward',
}

// RUNS-12: auto-advance is a per-browser UI preference, not app/demo data —
// a dedicated localStorage key rather than DemoState (which would need a
// schema version bump + migration step for what's just a UI toggle).
const AUTO_ADVANCE_STORAGE_KEY = 'testlane-runs-auto-advance'

function readAutoAdvancePref(): boolean {
  if (typeof window === 'undefined') return true
  const raw = window.localStorage.getItem(AUTO_ADVANCE_STORAGE_KEY)
  return raw === null ? true : raw === 'true' // ON by default (Riley, Testiny-style)
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true
  if (target.isContentEditable) return true
  return !!target.closest('input, textarea, select, [contenteditable="true"]')
}

// V1 picker — `/testruns` routes to RunsScreenV2; these labels stay aligned
// with the Active/Closed/Archived vocabulary in case V1 is ever restored.
const PICKER_PILL: Record<string, { cls: string; lbl: string }> = {
  act: { cls: 'p-act', lbl: 'Active' },
  sealed: { cls: 'p-closed', lbl: 'Closed' },
}

const ED_TABS: { id: EdTab; label: string }[] = [
  { id: 'details', label: 'Details' },
  { id: 'comments', label: 'Comments' },
  { id: 'defects', label: 'Defects' },
  { id: 'requirements', label: 'Requirements' },
  { id: 'history', label: 'History' },
]

const FILTER_TABS: { id: FilterTab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'Not run', label: 'Not run' },
  { id: 'Passed', label: 'Pass' },
  { id: 'Failed', label: 'Fail' },
  { id: 'Blocked', label: 'Blocked' },
  { id: 'Skipped', label: 'Skipped' },
]

interface RunCaseRow {
  caseId: string
  case: Case
  status: ExecStatus
  assignee: string
  comments: number
}

interface RunFilter {
  result: ExecStatus | 'all'
  assignee: string
  priority: string
  type: string
}

const DEFAULT_ADV_FILTER: RunFilter = { result: 'all', assignee: '', priority: '', type: '' }

function caseFromRunSnapshot(run: DemoRun, caseId: string): Case | undefined {
  const snap = run.caseIndex?.[caseId]
  if (!snap) return undefined
  return {
    id: caseId,
    caseKey: snap.caseKey || undefined,
    projectId: run.projectId,
    title: snap.title,
    priority: snap.priority,
    type: snap.type,
    steps: [],
    generalComments: [],
    updatedAt: run.createdAt,
  }
}

export function RunsScreen() {
  const router = useRouter()
  const pathname = usePathname()
  const params = useParams()
  const {
    activeProject,
    activeCases,
    activeFolders,
    activeRuns,
    state,
    getCase,
    getDefect,
    getRequirement,
    updateExecution,
    addStepComment,
    addGeneralComment,
    registerDefectOnExecution,
    ingestDefect,
    loadDefectsPage,
    setCurrentRun,
    isRunSealed,
    sealRun,
    unsealRun,
    duplicateRun,
    deleteRun,
    archiveRun,
    unarchiveRun,
    getStepSnapshotId,
    listSavedFilters,
    saveFilter,
    renameSavedFilter,
    deleteSavedFilter,
    assignRunCases,
    currentActor,
    activeProjectDataLoading,
    loadRunsPage,
    ensureCasesLoaded,
    ensureRunByKey,
    projectCaseCount,
    folderCountProjectId,
  } = useFresh()
  const openHelp = useOpenHelp()
  const { prefs, rememberRunCaseTab } = useUiPreferences(currentActor?.id)
  const lastOpenedRunCaseRef = useRef<string | null>(null)
  const hasCases =
    (folderCountProjectId === activeProject.id ? projectCaseCount : activeCases.length) > 0

  const { byId: userDirectoryById, inactiveById } = useUserDirectory(
    isRealId(activeProject.id) ? activeProject.id : undefined,
  )

  const runKeyFromUrl = (params.runKey as string | undefined) ?? parseTestRunKey(pathname) ?? undefined
  const caseKeyFromUrl = (params.caseKey as string | undefined) ?? parseTestRunCaseKey(pathname) ?? undefined
  const currentRun: DemoRun | undefined = useMemo(() => {
    if (!runKeyFromUrl) return undefined
    return activeRuns.find((r) => r.runKey === runKeyFromUrl)
  }, [activeRuns, runKeyFromUrl])

  const runCreatorName = useMemo(() => {
    if (!currentRun) return '—'
    if (currentRun.createdByName) return currentRun.createdByName
    if (currentRun.createdBy) return resolveActorName(userDirectoryById, currentRun.createdBy)
    return '—'
  }, [currentRun, userDirectoryById])

  const runCreatorInactive = useMemo(
    () => (currentRun?.createdBy ? inactiveById.get(currentRun.createdBy) === true : false),
    [currentRun?.createdBy, inactiveById],
  )

  const runHistoryEntries = useMemo(() => {
    if (!currentRun?.executionLog?.length) return []
    return [...currentRun.executionLog].sort(
      (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime(),
    )
  }, [currentRun?.executionLog])

  const urlProjectKey = pathname.split('/').filter(Boolean)[0]?.toUpperCase() ?? ''
  const projectMismatch = !!urlProjectKey && urlProjectKey !== activeProject.key.toUpperCase()

  const [createOpen, setCreateOpen] = useState(false)
  const [addCasesOpen, setAddCasesOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [rerunOpen, setRerunOpen] = useState(false)
  const [rerunPreset, setRerunPreset] = useState<RerunInclude>('failedBlocked')
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)
  const [deleteRunConfirmOpen, setDeleteRunConfirmOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const closeRunConfirm = useCallback(() => setCloseConfirmOpen(false), [])
  const closeHistory = useCallback(() => setHistoryOpen(false), [])
  const closeRunDialog = useDialog({
    open: closeConfirmOpen,
    onClose: closeRunConfirm,
    resizable: true,
  })
  const runHistoryDialog = useDialog({
    open: historyOpen,
    onClose: closeHistory,
    resizable: true,
  })
  const [expandedChains, setExpandedChains] = useState<Set<string>>(() => new Set())
  const [showArchived, setShowArchived] = useState(false)
  const [filter, setFilter] = useState<FilterTab>('all')
  const [advFilter, setAdvFilter] = useState<RunFilter>(DEFAULT_ADV_FILTER)
  const [filterOpen, setFilterOpen] = useState(false)
  const [runSearch, setRunSearch] = useState('')
  const [activeCaseId, setActiveCaseId] = useState('')
  const [autoAdvance, setAutoAdvanceState] = useState<boolean>(() => readAutoAdvancePref())
  const setAutoAdvance = useCallback((value: boolean) => {
    setAutoAdvanceState(value)
    if (typeof window !== 'undefined') window.localStorage.setItem(AUTO_ADVANCE_STORAGE_KEY, String(value))
  }, [])
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string | null>>(new Set())
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [assignMenuOpen, setAssignMenuOpen] = useState(false)
  const [bulkMembers, setBulkMembers] = useState<RealProjectMember[] | null>(null)
  const [bulkMembersLoading, setBulkMembersLoading] = useState(false)
  const assignMenuRef = useRef<HTMLDivElement>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const [runsPageSize, setRunsPageSize] = useState(25)
  const [runsPage, setRunsPage] = useState(1)
  const [runsHasMore, setRunsHasMore] = useState(false)
  const [runsPageIds, setRunsPageIds] = useState<string[]>([])
  const [runsPageLoading, setRunsPageLoading] = useState(false)
  const runsBeforeStackRef = useRef<(string | undefined)[]>([undefined])
  const [exportOpen, setExportOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<ExportFormatChoice | undefined>(undefined)
  const [edTab, setEdTab] = useState<EdTab>('details')
  const [summaryOpen, setSummaryOpen] = useState(true)
  const [summaryTab, setSummaryTab] = useState<'team' | 'defects' | 'details'>('team')
  const [edVisible, setEdVisible] = useState(true)
  const [edFullscreen, setEdFullscreen] = useState(false)
  const [caseIdTooltip, setCaseIdTooltip] = useState<{
    caseId: string
    x: number
    y: number
  } | null>(null)
  const pickerRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLDivElement>(null)
  const caseIdHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (projectMismatch) return
    if (!runKeyFromUrl || currentRun) return
    if (activeProjectDataLoading) return
    let cancelled = false
    void ensureRunByKey(runKeyFromUrl).then((found) => {
      if (cancelled) return
      if (!found) router.replace(testRunPath(activeProject.key))
    })
    return () => {
      cancelled = true
    }
  }, [projectMismatch, runKeyFromUrl, currentRun, activeProjectDataLoading, activeProject.key, router, ensureRunByKey])

  useEffect(() => {
    if (projectMismatch) return
    if (!currentRun) return
    const caseId = activeCaseId || currentRun.caseOrder[0]
    if (!caseId) return
    if (getCase(caseId)) return
    void ensureCasesLoaded([caseId])
  }, [projectMismatch, currentRun, activeCaseId, ensureCasesLoaded, getCase])

  useEffect(() => {
    let cancelled = false
    const before = runsBeforeStackRef.current[runsPage - 1]
    setRunsPageLoading(true)
    void loadRunsPage({ limit: runsPageSize, before })
      .then((result) => {
        if (cancelled) return
        setRunsPageIds(result.runs.map((r) => r.id))
        setRunsHasMore(result.hasMore)
        const stack = runsBeforeStackRef.current.slice(0, runsPage)
        stack[runsPage] = result.nextBefore
        runsBeforeStackRef.current = stack
        setRunsPageLoading(false)
      })
      .catch(() => {
        if (!cancelled) setRunsPageLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [runsPageSize, runsPage, loadRunsPage, activeProject.id])

  useEffect(() => {
    if (projectMismatch) return
    if (runKeyFromUrl) return
    if (activeRuns.length === 0) return

    const lastRunId = state.currentRunIdByProject?.[activeProject.id]
    const preferred = lastRunId
      ? activeRuns.find((r) => r.id === lastRunId)
      : undefined
    const target = preferred ?? activeRuns[0]
    router.push(testRunPath(activeProject.key, target.runKey))
  }, [projectMismatch, runKeyFromUrl, activeRuns, activeProject.key, activeProject.id, state.currentRunIdByProject, router])

  useEffect(() => {
    if (currentRun) setCurrentRun(currentRun.id)
  }, [currentRun?.id, setCurrentRun])

  // Clear bulk selection when switching runs (ids are run-scoped).
  useEffect(() => {
    setSelectedIds(new Set())
    setAssignMenuOpen(false)
  }, [currentRun?.id])

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (assignMenuRef.current && !assignMenuRef.current.contains(e.target as Node)) {
        setAssignMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  const canMutateCaseAssignee =
    !!currentRun && !isRunSealed && !isViewerRole(currentActor.role)

  const toggleSelected = useCallback((caseId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(caseId)) next.delete(caseId)
      else next.add(caseId)
      return next
    })
  }, [])

  const openBulkAssignMenu = useCallback(() => {
    setAssignMenuOpen((v) => !v)
    if (bulkMembers === null && !bulkMembersLoading && currentRun) {
      setBulkMembersLoading(true)
      fetchRealProjectMembers(activeProject.id)
        .then(setBulkMembers)
        .catch(() => setBulkMembers([]))
        .finally(() => setBulkMembersLoading(false))
    }
  }, [bulkMembers, bulkMembersLoading, currentRun, activeProject.id])

  const bulkAssignSelected = useCallback(
    (name: string, userId: string | null) => {
      void assignRunCases([...selectedIds], name, { userId })
      setAssignMenuOpen(false)
      setSelectedIds(new Set())
    },
    [assignRunCases, selectedIds],
  )

  const handleSealToggle = useCallback(() => {
    if (!currentRun) return
    if (currentRun.sealed) {
      unsealRun()
    } else {
      // Closing gets an explicit confirmation step with a re-run shortcut (Area C).
      setCloseConfirmOpen(true)
    }
  }, [currentRun, unsealRun])

  const handleDuplicate = useCallback(() => {
    if (!currentRun) return
    void duplicateRun(currentRun.id).then((result) => {
      if (result) router.push(testRunPath(activeProject.key, result.runKey))
    })
  }, [currentRun, duplicateRun, activeProject.key, router])

  const handleDelete = useCallback(() => {
    if (!currentRun) return
    setDeleteRunConfirmOpen(true)
  }, [currentRun])

  const confirmDeleteRun = useCallback(() => {
    if (!currentRun) return
    deleteRun(currentRun.id)
    setDeleteRunConfirmOpen(false)
    router.push(testRunPath(activeProject.key))
  }, [currentRun, deleteRun, activeProject.key, router])

  const handleSelectRun = useCallback(
    (run: DemoRun) => {
      router.push(testRunPath(activeProject.key, run.runKey))
      setPickerOpen(false)
      setPickerQuery('')
    },
    [activeProject.key, router],
  )

  const summary = useMemo(() => (currentRun ? runSummary(currentRun) : null), [currentRun])

  const runRows: RunCaseRow[] = useMemo(() => {
    if (!currentRun) return []
    return currentRun.caseOrder
      .map((caseId) => {
        const caseData = getCase(caseId) ?? caseFromRunSnapshot(currentRun, caseId)
        if (!caseData) return null
        const ex = currentRun.executions[caseId]
        return {
          caseId,
          case: caseData,
          status: ex?.status ?? 'Not run',
          assignee: displayAssigneeName(ex?.assignee ?? caseData.assignee),
          comments: commentCount(caseData),
        }
      })
      .filter((r): r is RunCaseRow => r !== null)
  }, [currentRun, getCase])

  const resolvedCaseId = activeCaseId || currentRun?.caseOrder[0] || ''
  useEffect(() => {
    if (!resolvedCaseId) {
      lastOpenedRunCaseRef.current = null
      return
    }
    if (lastOpenedRunCaseRef.current === resolvedCaseId) return
    lastOpenedRunCaseRef.current = resolvedCaseId
    const remembered = prefs.lastRunCaseTabByCaseId[resolvedCaseId] ?? prefs.lastRunCaseTab
    setEdTab(remembered)
  }, [resolvedCaseId, prefs.lastRunCaseTab, prefs.lastRunCaseTabByCaseId])
  const active =
    getCase(resolvedCaseId) ??
    (currentRun ? caseFromRunSnapshot(currentRun, resolvedCaseId) : undefined)
  const activeEx = currentRun?.executions[resolvedCaseId]
  // VF-33l (2026-09-16): Riley confirmed Testlane should match Testiny, which does not
  // restrict defect create/link to Failed/Blocked executions -- gate on run-sealed only.
  const canMutateDefects = !isRunSealed && !!currentRun

  const caseLinkedRequirements = useMemo(() => {
    const ids = active?.requirementIds ?? []
    return ids.map((id) => getRequirement(id)).filter(Boolean) as import('../data/demo-model').Requirement[]
  }, [active?.requirementIds, getRequirement])

  const pickerRows = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase()
    const toItem = (run: DemoRun) => {
      const meta = RUN_PICKER_LIST.find((r) => r.id === run.id)
      const s = runSummary(run)
      const pct = s.total ? Math.round(((s.total - s.notRun) / s.total) * 100) : 0
      return {
        run,
        name: run.name,
        runKey: run.runKey,
        status: run.sealed ? 'sealed' as const : (meta?.status ?? 'act'),
        pct,
        cases: s.total,
      }
    }
    const pageRuns =
      runsPageIds.length === 0
        ? activeRuns
        : activeRuns.filter((r) => runsPageIds.includes(r.id))
    if (q) {
      // Searching flattens chain grouping so every match is reachable.
      return pageRuns
        .filter((r) => r.name.toLowerCase().includes(q) || r.runKey.includes(q))
        .map((run) => ({ item: toItem(run), depth: 0, childCount: 0, chainRootId: run.id }))
    }
    // Group re-run chains under their origin run (Area C) — one logical regression per chain.
    const activeIds = new Set(pageRuns.map((r) => r.id))
    const roots = pageRuns.filter((r) => !r.rerunOf || !activeIds.has(r.rerunOf))
    const rows: { item: ReturnType<typeof toItem>; depth: number; childCount: number; chainRootId: string }[] = []
    for (const root of roots) {
      const children = runChainMembers(activeRuns, root.id).filter((c) => c.id !== root.id)
      rows.push({ item: toItem(root), depth: 0, childCount: children.length, chainRootId: root.id })
      if (expandedChains.has(root.id)) {
        for (const child of children) {
          rows.push({ item: toItem(child), depth: 1, childCount: 0, chainRootId: root.id })
        }
      }
    }
    return rows
  }, [activeRuns, pickerQuery, expandedChains, runsPageIds])

  const filteredRows = useMemo(() => {
    const sq = runSearch.trim().toLowerCase()
    return runRows.filter((row) => {
      if (filter !== 'all' && row.status !== filter) return false
      if (advFilter.result !== 'all' && row.status !== advFilter.result) return false
      if (advFilter.assignee && row.assignee !== advFilter.assignee) return false
      if (advFilter.priority && row.case.priority !== advFilter.priority) return false
      if (advFilter.type && row.case.type !== advFilter.type) return false
      if (sq) {
        const caseKey = (row.case.caseKey ?? '').toLowerCase()
        if (
          !row.case.id.toLowerCase().includes(sq) &&
          !caseKey.includes(sq) &&
          !row.case.title.toLowerCase().includes(sq)
        ) {
          return false
        }
      }
      return true
    })
  }, [runRows, filter, runSearch, advFilter])

  const groupedRows = useMemo(() => {
    const folderMap = new Map(activeFolders.map((f) => [f.id, f]))
    const groups: { folderId: string | null; folderName: string; rows: RunCaseRow[] }[] = []
    const seen = new Map<string | null, number>()

    for (const row of filteredRows) {
      const folderId = row.case.folderId ?? null
      if (!seen.has(folderId)) {
        seen.set(folderId, groups.length)
        groups.push({
          folderId,
          folderName: folderId ? (folderMap.get(folderId)?.name ?? 'No folder') : 'No folder',
          rows: [],
        })
      }
      groups[seen.get(folderId)!].rows.push(row)
    }
    return groups
  }, [filteredRows, activeFolders])

  // Navigable order = on-screen folder grouping order (first-appearance),
  // flattened. Includes cases in collapsed folders so advance can expand
  // into them (Noel 2026-08-06: auto-expand, don't skip). filteredRows stays
  // intact for export + filter semantics; runRows for team summary.
  const navigableRows = useMemo(
    () => groupedRows.flatMap((g) => g.rows),
    [groupedRows],
  )

  const uniqueAssignees = useMemo(
    () => [...new Set(runRows.map((r) => r.assignee).filter(Boolean))].sort(),
    [runRows],
  )

  const uniqueTypes = useMemo(
    () => [...new Set(runRows.map((r) => r.case.type).filter(Boolean))].sort(),
    [runRows],
  )

  const advFilterActive =
    advFilter.result !== 'all' ||
    advFilter.assignee !== '' ||
    advFilter.priority !== '' ||
    advFilter.type !== ''

  // Area K: saved filters (surface 'testruns') — filter bar only, execution UX untouched.
  const savedRunFilters = useMemo(() => listSavedFilters('testruns'), [listSavedFilters])
  const [saveFilterName, setSaveFilterName] = useState('')
  // BUG-67: deleting a saved filter had no confirmation step at all.
  const [deleteFilterConfirmId, setDeleteFilterConfirmId] = useState<string | null>(null)
  const runFilterIsActive = filter !== 'all' || advFilterActive || !!runSearch.trim()

  const handleSaveRunFilter = useCallback(() => {
    const name = saveFilterName.trim()
    if (!name || !runFilterIsActive) return
    saveFilter({
      surface: 'testruns',
      name,
      runFilter: {
        quickTab: filter,
        result: advFilter.result,
        assignee: advFilter.assignee,
        priority: advFilter.priority,
        type: advFilter.type,
        search: runSearch.trim(),
      },
    })
    setSaveFilterName('')
  }, [saveFilterName, runFilterIsActive, saveFilter, filter, advFilter, runSearch])

  const applySavedRunFilter = useCallback(
    (filterId: string) => {
      const saved = savedRunFilters.find((f) => f.id === filterId)
      if (!saved?.runFilter) return
      setFilter((saved.runFilter.quickTab as FilterTab) || 'all')
      setAdvFilter({
        result: (saved.runFilter.result as ExecStatus | 'all') || 'all',
        assignee: saved.runFilter.assignee,
        priority: saved.runFilter.priority,
        type: saved.runFilter.type,
      })
      setRunSearch(saved.runFilter.search)
    },
    [savedRunFilters],
  )

  const teamSummary = useMemo(() => {
    if (!currentRun) return []
    const byAssignee = new Map<string, { passed: number; failed: number; blocked: number; notRun: number; skipped: number; total: number }>()
    for (const row of runRows) {
      const key = row.assignee || 'Unassigned'
      const prev = byAssignee.get(key) ?? { passed: 0, failed: 0, blocked: 0, notRun: 0, skipped: 0, total: 0 }
      prev.total += 1
      if (row.status === 'Passed') prev.passed += 1
      else if (row.status === 'Failed') prev.failed += 1
      else if (row.status === 'Blocked') prev.blocked += 1
      else if (row.status === 'Skipped') prev.skipped += 1
      else prev.notRun += 1
      byAssignee.set(key, prev)
    }
    return [...byAssignee.entries()].map(([name, counts]) => ({ name, ...counts }))
  }, [runRows, currentRun])

  useEffect(() => {
    if (!currentRun) return
    if (caseKeyFromUrl) {
      const key = slugToCaseKey(caseKeyFromUrl)
      const match = currentRun.caseOrder.find((cid) => {
        const c = getCase(cid) ?? caseFromRunSnapshot(currentRun, cid)
        return c?.caseKey === key
      })
      if (match) {
        setActiveCaseId(match)
        return
      }
    }
    setActiveCaseId(currentRun.caseOrder[0] ?? '')
  }, [currentRun?.id])

  useEffect(() => {
    if (!activeCaseId) return
    document
      .getElementById(`run-case-${activeCaseId}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [activeCaseId])

  useEffect(() => {
    if (projectMismatch) return
    if (!currentRun) return
    const caseId = activeCaseId || currentRun.caseOrder[0] || ''
    if (!caseId) return
    const activeCase = getCase(caseId) ?? caseFromRunSnapshot(currentRun, caseId)
    if (!activeCase?.caseKey) return
    const target = testRunCasePath(activeProject.key, currentRun.runKey, activeCase.caseKey)
    if (pathname !== target) {
      window.history.replaceState(null, '', target)
    }
  }, [projectMismatch, activeCaseId, currentRun?.runKey, currentRun?.caseOrder, activeProject.key, pathname, getCase])

  useEffect(() => {
    if (!currentRun) return
    setFilter('all')
    setRunSearch('')
    setAdvFilter(DEFAULT_ADV_FILTER)
    setFilterOpen(false)
  }, [currentRun?.id])

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false)
        setPickerQuery('')
      }
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) {
        setFilterOpen(false)
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  const toggleFolder = useCallback((folderId: string | null) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderId)) next.delete(folderId)
      else next.add(folderId)
      return next
    })
  }, [])

  const navCase = useCallback(
    (dir: number) => {
      const caseId = activeCaseId || currentRun?.caseOrder[0] || ''
      const list = navigableRows
      const pos = list.findIndex((r) => r.caseId === caseId)
      const start = pos >= 0 ? pos : 0
      let next = start + dir
      if (next < 0) next = 0
      if (next >= list.length) next = list.length - 1
      const target = list[next]
      if (!target) return
      // Auto-expand if the target lives in a collapsed folder (don't skip).
      const folderId = target.case.folderId ?? null
      if (collapsedFolders.has(folderId)) {
        setCollapsedFolders((prev) => {
          const nextSet = new Set(prev)
          nextSet.delete(folderId)
          return nextSet
        })
      }
      setActiveCaseId(target.caseId)
      setEdVisible(true)
    },
    [activeCaseId, currentRun, navigableRows, collapsedFolders],
  )

  const setResult = useCallback(
    (result: ExecStatus) => {
      if (result === 'Not run' || isRunSealed) return
      const caseId = activeCaseId || currentRun?.caseOrder[0] || ''
      if (!caseId) return
      updateExecution(caseId, { status: result })
      // RUNS-12: auto-advance to the next case after recording a result,
      // Testiny-style — toggleable, ON by default (see autoAdvance state).
      if (autoAdvance) navCase(1)
    },
    [activeCaseId, currentRun, updateExecution, isRunSealed, autoAdvance, navCase],
  )

  const clearResult = useCallback(() => {
    if (isRunSealed) return
    const caseId = activeCaseId || currentRun?.caseOrder[0] || ''
    if (!caseId) return
    updateExecution(caseId, { status: 'Not run' })
  }, [activeCaseId, currentRun, updateExecution, isRunSealed])

  const setStepR = useCallback(
    (caseId: string, stepId: string, result: ExecStatus) => {
      if (isRunSealed || !currentRun) return
      const ex = currentRun.executions[caseId] ?? { status: 'Not run' as ExecStatus, stepResults: {} }
      updateExecution(caseId, {
        stepResults: { ...ex.stepResults, [stepId]: result },
      })
    },
    [currentRun, updateExecution, isRunSealed],
  )

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (isTypingTarget(e.target)) return
      if (isRunSealed) return
      const k = e.key.toLowerCase()
      // Multi-select: do not apply P/F/B/S / 0 to the selection (bulk results out of scope).
      const multiSelect = selectedIds.size > 1
      const map: Record<string, ExecStatus> = { p: 'Passed', f: 'Failed', b: 'Blocked', s: 'Skipped' }
      if (map[k]) {
        if (multiSelect) return
        setResult(map[k])
      }
      if (k === '0') {
        if (multiSelect) return
        clearResult() // RUNS-11: clear a result back to Not run
      }
      if (e.key === 'ArrowDown') { e.preventDefault(); navCase(1) }
      if (e.key === 'ArrowUp') { e.preventDefault(); navCase(-1) }
      if (k === 'd' && canMutateDefects) setEdTab('defects')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navCase, setResult, clearResult, isRunSealed, canMutateDefects, selectedIds])

  const handleExport = useCallback((format?: ExportFormatChoice) => {
    setExportFormat(format)
    setExportOpen(true)
  }, [])

  const filterSummaryLabel = useMemo(() => {
    const parts: string[] = []
    if (filter !== 'all') parts.push(filter)
    if (advFilter.result !== 'all' && advFilter.result !== filter) parts.push(advFilter.result)
    if (advFilter.assignee) parts.push(`Assignee: ${advFilter.assignee}`)
    if (advFilter.priority) parts.push(advFilter.priority)
    if (advFilter.type) parts.push(advFilter.type)
    if (runSearch.trim()) parts.push(`“${runSearch.trim()}”`)
    return parts.join(' + ')
  }, [filter, advFilter, runSearch])

  const exportContext: ExportDrawerContext | null = useMemo(() => {
    if (!currentRun) return null
    return {
      entry: 'run' as const,
      run: currentRun,
      wholeLabel: `This test run — ${currentRun.runKey} ${currentRun.name}`,
      wholeCount: currentRun.caseOrder.length,
      filterLabel: filterSummaryLabel || undefined,
      filteredCaseIds: filterSummaryLabel ? filteredRows.map((r) => r.caseId) : undefined,
      selectedCaseIds: selectedIds.size > 0 ? [...selectedIds] : [],
      fileStem: `run-${currentRun.runKey}`,
      initialFormat: exportFormat,
    }
  }, [currentRun, filterSummaryLabel, filteredRows, exportFormat, selectedIds])

  const exportDrawer = (
    <ExportDrawer open={exportOpen} onClose={() => setExportOpen(false)} context={exportContext} />
  )

  const handleCreateRerun = useCallback(() => {
    setRerunPreset('failedBlocked')
    setRerunOpen(true)
  }, [])

  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false)
  const [renameRunFilter, setRenameRunFilter] = useState<{ id: string; name: string } | null>(null)

  const handleArchive = useCallback(() => {
    if (!currentRun || !currentRun.sealed) return
    setArchiveConfirmOpen(true)
  }, [currentRun])

  const archivedRuns = useMemo(
    () => state.runs.filter((r) => r.projectId === activeProject.id && r.archivedAt && !r.recycledAt),
    [state.runs, activeProject.id],
  )

  // Re-run chain for the current run (Area C lineage).
  const projectRunsAll = useMemo(
    () => state.runs.filter((r) => r.projectId === activeProject.id),
    [state.runs, activeProject.id],
  )
  const runChain = useMemo(() => {
    if (!currentRun) return []
    return runChainMembers(projectRunsAll, runChainRootId(projectRunsAll, currentRun))
  }, [projectRunsAll, currentRun])

  const rerunModal = (
    <CreateRerunModal
      open={rerunOpen}
      sourceRun={currentRun}
      initialInclude={rerunPreset}
      onClose={() => setRerunOpen(false)}
    />
  )

  const deleteRunConfirmDialog = currentRun ? (
    <ConfirmDialog
      open={deleteRunConfirmOpen}
      title="Delete test run?"
      message={
        <>
          Delete &ldquo;{currentRun.name}&rdquo;? It will move to the Recycle Bin, where it can be restored.
        </>
      }
      confirmLabel="Delete"
      severity="danger"
      onConfirm={confirmDeleteRun}
      onCancel={() => setDeleteRunConfirmOpen(false)}
    />
  ) : null

  const closeConfirmDialog = closeConfirmOpen && currentRun && summary ? (
    <div className="modal-backdrop" {...closeRunDialog.getBackdropProps()}>
      <div className="create-dialog" style={closeRunDialog.dialogStyle} {...closeRunDialog.getDialogProps()}>
        <div className="shortcuts-hd" {...closeRunDialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={closeRunDialog.titleId}>Close test run {currentRun.runKey}?</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={closeRunDialog.toggleMaximize} aria-label={closeRunDialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${closeRunDialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" onClick={closeRunConfirm} aria-label="Close">
              <i className="ti ti-x" aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body">
          <div style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.5 }}>
            {summary.failed} failed and {summary.blocked} blocked case{summary.failed + summary.blocked === 1 ? '' : 's'} will
            remain in this result set. Closing seals the run — results become read-only.
          </div>
        </div>
        <div className="create-foot" style={{ flexWrap: 'wrap' }}>
          <button type="button" className="btn" onClick={() => setCloseConfirmOpen(false)}>Cancel</button>
          <button
            type="button"
            className="btn"
            disabled={summary.failed + summary.blocked === 0}
            onClick={() => {
              sealRun()
              setCloseConfirmOpen(false)
              setRerunPreset('failedBlocked')
              setRerunOpen(true)
            }}
          >
            <i className="ti ti-repeat" style={{ fontSize: 11 }} /> Close &amp; create re-run ({summary.failed + summary.blocked})…
          </button>
          <button
            type="button"
            className="btn btn-p"
            onClick={() => {
              sealRun()
              setCloseConfirmOpen(false)
            }}
          >
            <i className="ti ti-lock" style={{ fontSize: 11 }} /> Close run
          </button>
        </div>
        <DialogResizeHandles dialog={closeRunDialog} />
      </div>
    </div>
  ) : null

  const runHistoryDialogEl = historyOpen && currentRun ? (
    <div className="modal-backdrop" {...runHistoryDialog.getBackdropProps()}>
      <div className="create-dialog" style={runHistoryDialog.dialogStyle} {...runHistoryDialog.getDialogProps()}>
        <div className="shortcuts-hd" {...runHistoryDialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={runHistoryDialog.titleId}>Run history — {currentRun.runKey}</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={runHistoryDialog.toggleMaximize} aria-label={runHistoryDialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${runHistoryDialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" onClick={closeHistory} aria-label="Close">
              <i className="ti ti-x" aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body" style={{ maxHeight: 420, overflow: 'auto' }}>
          <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 12, lineHeight: 1.5 }}>
            Created by{' '}
            <UserNameDisplay name={runCreatorName} inactive={runCreatorInactive} />
            {' · '}
            <span title={formatAuditTimestampTitle(currentRun.createdAt)}>
              {formatAuditTimestamp(currentRun.createdAt)}
            </span>
          </div>
          {runHistoryEntries.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text3)' }}>No execution events recorded for this run.</div>
          ) : (
            runHistoryEntries.map((entry) => {
              const caseRef = currentRun.caseIndex?.[entry.caseId]?.caseKey ?? entry.caseId.slice(-6)
              const transition = entry.event === 'created'
                ? 'Record created'
                : `${entry.from} → ${entry.to}`
              return (
                <div key={entry.id} className="ed-hist-item">
                  <div
                    className="ed-hist-dot"
                    style={{
                      background:
                        entry.event === 'created' ? 'var(--accent)' :
                        entry.to === 'Passed' ? 'var(--pass)' :
                        entry.to === 'Failed' ? 'var(--fail)' :
                        entry.to === 'Blocked' ? 'var(--block)' :
                        'var(--text3)',
                    }}
                  />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--text)' }}>{transition}</div>
                    <div style={{ fontSize: 10.5, color: 'var(--text3)' }}>
                      <UserNameDisplay name={entry.by} inactive={entry.byInactive} />
                      {' · '}
                      <span title={formatAuditTimestampTitle(entry.at)}>{formatAuditTimestamp(entry.at)}</span>
                      {' · '}
                      {caseRef}
                    </div>
                  </div>
                </div>
              )
            })
          )}
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={closeHistory}>Close</button>
        </div>
        <DialogResizeHandles dialog={runHistoryDialog} />
      </div>
    </div>
  ) : null

  const testRunsTopbar = (
    <TestRunsTopbar
      currentRun={currentRun}
      onSealToggle={handleSealToggle}
      onDuplicate={handleDuplicate}
      onDelete={handleDelete}
      onCreateRun={() => setCreateOpen(true)}
      onEdit={() => setEditOpen(true)}
      onExport={handleExport}
      onCreateRerun={handleCreateRerun}
      onArchive={handleArchive}
      onShowHistory={() => setHistoryOpen(true)}
    />
  )

  const runActions = (
    <div className="tr-run-actions">
      {currentRun ? <RunAssigneesControl projectId={activeProject.id} run={currentRun} /> : null}
      {testRunsTopbar}
    </div>
  )

  const runsFreshTopbar = (
    <FreshTopbar
      breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'testruns', 'Test runs', currentRun?.runKey)}
      searchPlaceholder="Search runs…"
      searchWidth={200}
    />
  )

  const runPicker = (
    <div className="run-sel-bar" ref={pickerRef}>
      <div className="run-sel-main">
        <button type="button" className="run-sel-btn" onClick={() => setPickerOpen((v) => !v)}>
          <i className="ti ti-player-play" style={{ fontSize: 11, color: 'var(--accent)' }} />
          <span className="run-sel-name">{currentRun?.name ?? 'Select a test run…'}</span>
          {currentRun ? (
            <span className="run-sel-key">{currentRun.runKey}</span>
          ) : null}
          <i className="ti ti-chevron-down" style={{ fontSize: 10, opacity: 0.5, flexShrink: 0 }} />
        </button>
        {pickerOpen ? (
          <div className="run-sel-dd open">
            <div className="run-sel-search">
              <i className="ti ti-search" />
              <input type="text" placeholder="Search runs…" value={pickerQuery} onChange={(e) => setPickerQuery(e.target.value)} autoFocus />
            </div>
            <div className="run-sel-list">
              {pickerRows.map(({ item: r, depth, childCount, chainRootId }) => {
                const pill = PICKER_PILL[r.status] ?? PICKER_PILL.act
                const expanded = expandedChains.has(chainRootId)
                return (
                  <div
                    key={r.run.id}
                    className={`run-sel-item${r.run.id === currentRun?.id ? ' on' : ''}`}
                    style={depth > 0 ? { paddingLeft: 26 } : undefined}
                    onClick={() => handleSelectRun(r.run)}
                  >
                    {childCount > 0 ? (
                      <button
                        type="button"
                        className="rsi-chain-toggle"
                        title={expanded ? 'Collapse re-runs' : `Show ${childCount} re-run${childCount === 1 ? '' : 's'}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          setExpandedChains((prev) => {
                            const next = new Set(prev)
                            if (next.has(chainRootId)) next.delete(chainRootId)
                            else next.add(chainRootId)
                            return next
                          })
                        }}
                      >
                        <i className={`ti ${expanded ? 'ti-chevron-down' : 'ti-chevron-right'}`} style={{ fontSize: 10 }} />
                      </button>
                    ) : depth > 0 ? (
                      <i className="ti ti-repeat" style={{ fontSize: 9, color: 'var(--text3)', flexShrink: 0 }} title="Re-run" />
                    ) : null}
                    <span className={`pill ${pill.cls}`} style={{ fontSize: 9.5, padding: '1px 5px', flexShrink: 0 }}>{pill.lbl}</span>
                    <span className="rsi-key">{r.runKey}</span>
                    <span className="rsi-name">{r.name}</span>
                    {childCount > 0 ? <span className="rsi-chain-count" title="Re-runs in this chain">⛓ {childCount}</span> : null}
                    <span className="rsi-meta">{r.pct}% · {r.cases}</span>
                  </div>
                )
              })}
            </div>
            <div className="tc-pagination" style={{ padding: '6px 8px', borderTop: '1px solid var(--border)' }}>
              <span style={{ fontSize: 11, color: 'var(--text2)', marginRight: 8 }}>Rows per page:</span>
              <select
                style={{ fontSize: 11, padding: '1px 4px' }}
                value={runsPageSize}
                onChange={(e) => {
                  setRunsPageSize(Number(e.target.value))
                  setRunsPage(1)
                  runsBeforeStackRef.current = [undefined]
                }}
              >
                <option value={10}>10</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
              </select>
              <span style={{ fontSize: 11, color: 'var(--text2)', margin: '0 12px' }}>
                {runsHasMore
                  ? `${(runsPage - 1) * runsPageSize + 1}–${(runsPage - 1) * runsPageSize + runsPageIds.length} of ${(runsPage - 1) * runsPageSize + runsPageIds.length}+`
                  : `${runsPageIds.length} runs`}
              </span>
              <button
                type="button"
                className="btn"
                style={{ padding: '1px 6px', fontSize: 12 }}
                disabled={runsPage <= 1}
                onClick={() => setRunsPage((p) => Math.max(1, p - 1))}
              >
                <i className="ti ti-chevron-left" style={{ fontSize: 13 }} />
              </button>
              <button
                type="button"
                className="btn"
                style={{ padding: '1px 6px', fontSize: 12 }}
                disabled={!runsHasMore}
                onClick={() => setRunsPage((p) => p + 1)}
              >
                <i className="ti ti-chevron-right" style={{ fontSize: 13 }} />
              </button>
            </div>
            {archivedRuns.length > 0 ? (
              <div className="run-sel-archived">
                <button type="button" className="run-sel-arch-toggle" onClick={() => setShowArchived((v) => !v)}>
                  <i className={`ti ${showArchived ? 'ti-chevron-down' : 'ti-chevron-right'}`} style={{ fontSize: 10 }} />
                  <i className="ti ti-archive" style={{ fontSize: 10 }} />
                  Archived ({archivedRuns.length})
                </button>
                {showArchived ? (
                  <div className="run-sel-arch-list">
                    {archivedRuns.map((r) => {
                      const s = runSummary(r)
                      return (
                        <div key={r.id} className="run-sel-item run-sel-item-archived" title="Archived — kept forever. Unarchive to return it to Closed.">
                          <span className="pill p-notrun" style={{ fontSize: 9.5, padding: '1px 5px', flexShrink: 0 }}>Archived</span>
                          <span className="rsi-key">{r.runKey}</span>
                          <span className="rsi-name">
                            {r.name}
                          </span>
                          <span className="rsi-meta">{s.total} cases</span>
                          <button
                            type="button"
                            className="btn"
                            style={{ fontSize: 9.5, padding: '1px 6px', flexShrink: 0 }}
                            onClick={(e) => {
                              e.stopPropagation()
                              unarchiveRun(r.id)
                            }}
                          >
                            Unarchive
                          </button>
                        </div>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
            <button type="button" className="run-sel-create" disabled={!hasCases} onClick={() => { setPickerOpen(false); setCreateOpen(true) }}>
              <i className="ti ti-plus" style={{ fontSize: 11 }} /> Create new run…
            </button>
          </div>
        ) : null}
      </div>
      {runActions}
    </div>
  )

  if (activeRuns.length === 0 && (activeProjectDataLoading || runsPageLoading)) {
    return (
      <div className="view runs-v12">
        {runsFreshTopbar}
        <div className="screen-wrap tr-screen-wrap">
          <div className="empty-state on">
            <div className="empty-card">
              <ScreenLoading label="Loading test runs…" />
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (activeRuns.length === 0) {
    // Close/Edit/trash/More are run-scoped — omit them from the DOM when the
    // project has zero runs (breadcrumb + sidebar carry context; Create stays
    // on the empty card).
    return (
      <div className="view runs-v12">
        {runsFreshTopbar}
        <div className="screen-wrap tr-screen-wrap">
          <div className="empty-state on">
            <div className="empty-card">
              <i className="ti ti-player-play" />
              <div className="empty-title">No runs in this project</div>
              <div className="empty-copy">Create a test run to start executing cases in this project.</div>
              <button
                type="button"
                className="btn btn-p"
                style={{ marginTop: 12 }}
                disabled={!hasCases}
                title={!hasCases ? 'Add test cases to this project before creating a run' : undefined}
                onClick={() => setCreateOpen(true)}
              >
                <i className="ti ti-plus" style={{ fontSize: 12 }} /> Create test run
              </button>
            </div>
          </div>
        </div>
        <CreateRunModal open={createOpen} onClose={() => setCreateOpen(false)} />
      </div>
    )
  }

  if (!currentRun) {
    return (
      <div className="view runs-v12">
        {runsFreshTopbar}
        <div className="screen-wrap tr-screen-wrap">
          <div className="tr-workspace">
            <div className="tr-lay tr-lay-select">
              <div className="ec-pane tr-queue panel">
                {runPicker}
                <div className="empty-state on" style={{ position: 'relative', flex: 1 }}>
                  <div className="empty-card">
                    <i className="ti ti-list-check" />
                    <div className="empty-title">Select a test run</div>
                    <div className="empty-copy">Choose a run from the picker above, or create a new one.</div>
                    <button
                      type="button"
                      className="btn btn-p"
                      style={{ marginTop: 12 }}
                      disabled={!hasCases}
                      title={!hasCases ? 'Add test cases to this project before creating a run' : undefined}
                      onClick={() => setCreateOpen(true)}
                    >
                      <i className="ti ti-plus" style={{ fontSize: 12 }} /> Create test run
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <CreateRunModal open={createOpen} onClose={() => setCreateOpen(false)} />
        {exportDrawer}
        {rerunModal}
        {closeConfirmDialog}
        {deleteRunConfirmDialog}
        {runHistoryDialogEl}
      </div>
    )
  }

  if (currentRun.caseOrder.length === 0) {
    return (
      <div className="view runs-v12">
        {runsFreshTopbar}
        <div className="screen-wrap tr-screen-wrap">
          <div className="tr-workspace">
            <div className="tr-lay tr-lay-select">
              <div className="ec-pane tr-queue panel">
                {runPicker}
                <div className="empty-state on" style={{ position: 'relative', flex: 1 }}>
                  <div className="empty-card">
                    <i className="ti ti-clipboard-plus" style={{ fontSize: 36, color: 'var(--accent)', marginBottom: 10 }} />
                    <div className="empty-title">Add test case to test run</div>
                    <div className="empty-copy">Test runs contain test cases to be executed on your test target.</div>
                    <button
                      type="button"
                      className="btn btn-p"
                      style={{ marginTop: 12 }}
                      onClick={() => setAddCasesOpen(true)}
                    >
                      <i className="ti ti-plus" style={{ fontSize: 12 }} /> Add to test run
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <CreateRunModal open={createOpen} onClose={() => setCreateOpen(false)} />
        <AddCasesToRunModal
          open={addCasesOpen}
          runId={currentRun?.id}
          onClose={() => setAddCasesOpen(false)}
        />
        {exportDrawer}
        {rerunModal}
        {closeConfirmDialog}
        {deleteRunConfirmDialog}
      </div>
    )
  }

  if (!active || !summary) return null

  const runMeta = RUN_PICKER_LIST.find((r) => r.id === currentRun.id)

  return (
    <div className="view runs-v12">
      {runsFreshTopbar}
      <div className="screen-wrap tr-screen-wrap">
        <div className="tr-workspace">
          <div className="tr-lay">
            <div className="ec-pane tr-queue panel">
          {runPicker}

          <div className="ec-run-hd">
            <div className="ec-rttl">{currentRun.name}</div>
            <div className="ec-rmt">
              <span className="ec-run-key">{currentRun.runKey}</span>
              <span className={`pill ${isRunSealed ? 'p-closed' : 'p-act'}`} style={{ fontSize: 10, padding: '1px 5px' }}>{isRunSealed ? 'Closed' : 'Active'}</span>
            </div>
            <div className="ec-summary-section">
              <div
                className="ec-summary-hd"
                onClick={() => setSummaryOpen((v) => !v)}
              >
                <i className={`ti ${summaryOpen ? 'ti-chevron-down' : 'ti-chevron-right'}`} style={{ fontSize: 10 }} />
                <span>Summary</span>
              </div>
              {summaryOpen && (
                <div className="ec-summary-body">
                  <div className="ec-run-summary">
                    <RunStatusInfographic
                      pass={summary.passed}
                      fail={summary.failed}
                      blocked={summary.blocked}
                      notrun={summary.notRun}
                      skipped={summary.skipped}
                      size={DONUT_CHART_SIZE}
                      compact
                      showCompleteLabel
                      interactive
                      activeStatus={filter}
                      onStatusClick={(s) => setFilter((prev) => (prev === s ? 'all' : s))}
                    />
                  </div>
                  <div className="ec-summary-tabs-panel">
                    <div className="ec-summary-tab-bar" role="tablist" aria-label="Run summary">
                      {(['team', 'defects', 'details'] as const).map((t) => (
                        <button
                          key={t}
                          type="button"
                          role="tab"
                          aria-selected={summaryTab === t}
                          className={`ec-summary-tab${summaryTab === t ? ' on' : ''}`}
                          onClick={() => setSummaryTab(t)}
                        >
                          {t.charAt(0).toUpperCase() + t.slice(1)}
                        </button>
                      ))}
                    </div>
                    {summaryTab === 'team' && (
                      <div className="ec-summary-tab-content">
                        {teamSummary.length === 0 ? (
                          <div style={{ fontSize: 11, color: 'var(--text3)', padding: '4px 0' }}>0 users</div>
                        ) : (
                          teamSummary.map((m) => {
                            const isActive = advFilter.assignee === m.name
                            return (
                              <button
                                type="button"
                                key={m.name}
                                className="ec-team-row"
                                aria-pressed={isActive}
                                style={{ cursor: 'pointer', borderRadius: 3, padding: '3px 4px', background: isActive ? 'rgba(25,118,210,.08)' : 'transparent', width: '100%', border: 'none', font: 'inherit', textAlign: 'left', display: 'flex', alignItems: 'center' }}
                                onClick={() =>
                                  setAdvFilter((f) => ({
                                    ...f,
                                    assignee: f.assignee === m.name ? '' : m.name,
                                  }))
                                }
                              >
                                <div className="ec-team-av">
                                  {m.name.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase()}
                                </div>
                                <div className="ec-team-name" style={{ color: isActive ? 'var(--accent)' : undefined }}>
                                  {m.name}
                                </div>
                                <div style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--text3)' }}>
                                  {m.total} {m.total === 1 ? 'case' : 'cases'} assigned
                                </div>
                              </button>
                            )
                          })
                        )}
                      </div>
                    )}
                    {summaryTab === 'defects' && (
                      <div className="ec-summary-tab-content">
                        <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 6, fontWeight: 500 }}>Create defect</div>
                        <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 8 }}>Test runs can be linked to defects from configured integrations.</div>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button type="button" className="btn" style={{ fontSize: 11, padding: '2px 8px' }} disabled>
                            <i className="ti ti-bug" style={{ fontSize: 11 }} /> Create defect
                          </button>
                          <button type="button" className="btn" style={{ fontSize: 11, padding: '2px 8px' }} disabled>
                            <i className="ti ti-link" style={{ fontSize: 11 }} /> Link defect
                          </button>
                        </div>
                      </div>
                    )}
                    {summaryTab === 'details' && (
                      <div className="ec-summary-tab-content">
                        {currentRun?.description ? (
                          <div style={{ display: 'flex', gap: 6, fontSize: 11, marginBottom: 4 }}>
                            <span style={{ color: 'var(--text3)', minWidth: 72 }}>Description:</span>
                            <span style={{ color: 'var(--text2)' }}>{currentRun.description}</span>
                          </div>
                        ) : null}
                        {currentRun?.due ? (
                          <div style={{ display: 'flex', gap: 6, fontSize: 11, marginBottom: 4 }}>
                            <span style={{ color: 'var(--text3)', minWidth: 72 }}>Due:</span>
                            <span style={{ color: 'var(--text2)' }}>{currentRun.due}</span>
                          </div>
                        ) : null}
                        {currentRun?.planName ? (
                          <div style={{ display: 'flex', gap: 6, fontSize: 11, marginBottom: 4 }}>
                            <span style={{ color: 'var(--text3)', minWidth: 72 }}>Plan:</span>
                            <span style={{ color: 'var(--text2)' }}>{currentRun.planName}</span>
                          </div>
                        ) : null}
                        {(currentRun?.createdBy || currentRun?.createdByName) ? (
                          <div style={{ display: 'flex', gap: 6, fontSize: 11, marginBottom: 4 }}>
                            <span style={{ color: 'var(--text3)', minWidth: 72 }}>Created by:</span>
                            <span style={{ color: 'var(--text2)' }}>
                              <UserNameDisplay name={runCreatorName} inactive={runCreatorInactive} />
                            </span>
                          </div>
                        ) : null}
                        {currentRun?.createdAt ? (
                          <div style={{ display: 'flex', gap: 6, fontSize: 11 }}>
                            <span style={{ color: 'var(--text3)', minWidth: 72 }}>Created:</span>
                            <span style={{ color: 'var(--text2)' }} title={formatAuditTimestampTitle(currentRun.createdAt)}>
                              {formatAuditTimestamp(currentRun.createdAt)}
                            </span>
                          </div>
                        ) : null}
                        {!currentRun?.description && !currentRun?.due && !currentRun?.planName
                          && !currentRun?.createdBy && !currentRun?.createdByName && !currentRun?.createdAt ? (
                          <div style={{ fontSize: 11, color: 'var(--text3)' }}>No additional details.</div>
                        ) : null}
                        {runChain.length > 1 ? (
                          <div className="rr-chain">
                            <div className="rr-chain-lbl">Run lineage</div>
                            <div className="rr-chain-strip">
                              {runChain.map((r, i) => {
                                const s = runSummary(r)
                                const isCurrent = r.id === currentRun?.id
                                return (
                                  <span key={r.id} style={{ display: 'inline-flex', alignItems: 'center' }}>
                                    {i > 0 ? <span className="rr-chain-arrow">→</span> : null}
                                    <button
                                      type="button"
                                      className={`rr-chain-node${isCurrent ? ' on' : ''}`}
                                      title={r.name}
                                      onClick={() => !isCurrent && handleSelectRun(r)}
                                    >
                                      <span className="rr-chain-key">{r.runKey}</span>
                                      <span className="rr-chain-gen">
                                        {i === 0 ? 'origin' : `Re-run ${i}`}
                                        {isCurrent ? ' (this run)' : ''}
                                      </span>
                                      <span className="rr-chain-counts">{s.failed}F·{s.blocked}B</span>
                                    </button>
                                  </span>
                                )
                              })}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {summaryOpen ? (
            <div
              className="resizer-h"
              data-resize="run-summary"
              data-min="120"
              role="separator"
              aria-label="Resize run summary"
              aria-orientation="horizontal"
            />
          ) : null}

          <div className="run-search-bar" ref={filterRef}>
            {!isRunSealed && currentRun ? (
              <button
                type="button"
                className="btn btn-p btn-sm"
                style={{ flexShrink: 0 }}
                onClick={() => setAddCasesOpen(true)}
              >
                <i className="ti ti-plus" style={{ fontSize: 11 }} /> Add cases
              </button>
            ) : null}
            <input className="run-search-input" type="text" placeholder="Search cases in this run…" value={runSearch} onChange={(e) => setRunSearch(e.target.value)} />
            <button
              type="button"
              className={`run-filter-btn${advFilterActive ? ' active' : ''}`}
              onClick={() => setFilterOpen((v) => !v)}
            >
              <i className="ti ti-filter" style={{ fontSize: 11 }} />
              Filter
              {advFilterActive ? <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)' }} /> : null}
            </button>
            {filterOpen ? (
              <div className="run-filter-panel">
                <div className="run-filter-row">
                  <label>Result</label>
                  <select
                    value={advFilter.result}
                    onChange={(e) => setAdvFilter((f) => ({ ...f, result: e.target.value as ExecStatus | 'all' }))}
                  >
                    <option value="all">All</option>
                    <option value="Not run">Not run</option>
                    <option value="Passed">Passed</option>
                    <option value="Failed">Failed</option>
                    <option value="Blocked">Blocked</option>
                    <option value="Skipped">Skipped</option>
                  </select>
                </div>
                <div className="run-filter-row">
                  <label>Assignee</label>
                  <select
                    value={advFilter.assignee}
                    onChange={(e) => setAdvFilter((f) => ({ ...f, assignee: e.target.value }))}
                  >
                    <option value="">Any</option>
                    {uniqueAssignees.map((a) => (
                      <option key={a} value={a}>{a}</option>
                    ))}
                  </select>
                </div>
                <div className="run-filter-row">
                  <label>Priority</label>
                  <select
                    value={advFilter.priority}
                    onChange={(e) => setAdvFilter((f) => ({ ...f, priority: e.target.value }))}
                  >
                    <option value="">Any</option>
                    <option value="Critical">Critical</option>
                    <option value="High">High</option>
                    <option value="Medium">Medium</option>
                    <option value="Low">Low</option>
                  </select>
                </div>
                <div className="run-filter-row">
                  <label>Type</label>
                  <select
                    value={advFilter.type}
                    onChange={(e) => setAdvFilter((f) => ({ ...f, type: e.target.value }))}
                  >
                    <option value="">Any</option>
                    {uniqueTypes.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>
                {advFilterActive ? (
                  <div
                    className="run-filter-clear"
                    onClick={() => setAdvFilter(DEFAULT_ADV_FILTER)}
                  >
                    Clear filters
                  </div>
                ) : null}

                {/* Area K: saved filters */}
                <div className="sf-sec">
                  <div className="sf-lbl">Saved filters (this project)</div>
                  {savedRunFilters.length === 0 ? (
                    <div className="sf-empty">No saved filters yet.</div>
                  ) : (
                    savedRunFilters.map((f) => (
                      <div key={f.id} className="sf-row">
                        <button type="button" className="sf-name" title="Apply this filter" onClick={() => applySavedRunFilter(f.id)}>
                          <i className="ti ti-filter" style={{ fontSize: 10 }} /> {f.name}
                        </button>
                        <button
                          type="button"
                          className="sf-ic"
                          title="Rename"
                          onClick={() => setRenameRunFilter({ id: f.id, name: f.name })}
                        >
                          <i className="ti ti-pencil" style={{ fontSize: 10 }} />
                        </button>
                        <button type="button" className="sf-ic" title="Delete" onClick={() => setDeleteFilterConfirmId(f.id)}>
                          <i className="ti ti-trash" style={{ fontSize: 10 }} />
                        </button>
                      </div>
                    ))
                  )}
                  <div className="sf-save-row">
                    <input
                      type="text"
                      placeholder={runFilterIsActive ? 'Name this filter…' : 'Set a filter first…'}
                      disabled={!runFilterIsActive}
                      value={saveFilterName}
                      onChange={(e) => setSaveFilterName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleSaveRunFilter()
                      }}
                      style={{ fontSize: 11, flex: 1 }}
                    />
                    <button
                      type="button"
                      className="btn"
                      style={{ fontSize: 10.5, padding: '2px 7px' }}
                      disabled={!runFilterIsActive || !saveFilterName.trim()}
                      onClick={handleSaveRunFilter}
                    >
                      <i className="ti ti-device-floppy" style={{ fontSize: 10 }} /> Save
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          <div className="ec-ftab-bar" role="tablist" aria-label="Filter cases by result">
            {FILTER_TABS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={filter === f.id}
                className={`ftab${filter === f.id ? ' on' : ''}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
            <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{runMeta?.cases ?? summary.total}</span>
          </div>

          {canMutateCaseAssignee ? (
            <div className={`bulk${selectedIds.size > 0 ? ' on' : ''}`}>
              <span className="bulk-n">{selectedIds.size} selected</span>
              <div style={{ position: 'relative' }} ref={assignMenuRef}>
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: 10.5, padding: '2px 7px' }}
                  onClick={openBulkAssignMenu}
                >
                  Assign
                </button>
                {assignMenuOpen ? (
                  <div className="ctx-menu" style={{ position: 'absolute', top: '100%', left: 0, marginTop: 4, zIndex: 300, width: 220 }}>
                    {bulkMembersLoading ? (
                      <div style={{ fontSize: 12, color: 'var(--text2)', padding: '6px 8px' }}>Loading members…</div>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="ctx-item"
                          onClick={() => bulkAssignSelected('', null)}
                        >
                          <i className="ti ti-user-off" /> Unassigned
                        </button>
                        {(bulkMembers ?? []).map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            className="ctx-item"
                            onClick={() => bulkAssignSelected(m.name, m.id)}
                          >
                            <i className="ti ti-user" /> {m.name}
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                className="btn"
                style={{ fontSize: 10.5, padding: '2px 7px', marginLeft: 'auto' }}
                onClick={() => setSelectedIds(new Set())}
              >
                <i className="ti ti-x" style={{ fontSize: 11 }} /> Clear
              </button>
            </div>
          ) : null}

          <div className="ec-list">
            {groupedRows.length === 0 ? (
              <div style={{ padding: 16, textAlign: 'center', color: 'var(--text3)', fontSize: 12 }}>No cases match filter</div>
            ) : (
              groupedRows.map((group) => {
                const collapsed = collapsedFolders.has(group.folderId)
                return (
                  <div key={group.folderId ?? '__unfiled__'} className="ec-folder-group">
                    <button
                      type="button"
                      className="ec-fold"
                      aria-expanded={!collapsed}
                      onClick={() => toggleFolder(group.folderId)}
                    >
                      <i className={`ti ${collapsed ? 'ti-chevron-right' : 'ti-chevron-down'}`} style={{ fontSize: 14, opacity: 0.55 }} aria-hidden />
                      <span className="ec-folder-name">{group.folderName}</span>
                      <span className="cpill">{group.rows.length}</span>
                    </button>
                    {!collapsed && group.rows.map((row) => (
                      <div
                        key={row.caseId}
                        id={`run-case-${row.caseId}`}
                        role="button"
                        tabIndex={0}
                        aria-pressed={resolvedCaseId === row.caseId}
                        aria-label={`${row.case.caseKey ?? row.case.id}: ${row.case.title}`}
                        className={`ec-case${resolvedCaseId === row.caseId ? ' on' : ''}${selectedIds.has(row.caseId) ? ' selected' : ''}`}
                        onClick={() => { setActiveCaseId(row.caseId); setEdVisible(true) }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setActiveCaseId(row.caseId)
                            setEdVisible(true)
                          }
                        }}
                      >
                        {canMutateCaseAssignee ? (
                          <input
                            type="checkbox"
                            className="ec-case-check"
                            checked={selectedIds.has(row.caseId)}
                            aria-label={`Select ${row.case.caseKey ?? row.case.id}`}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              e.stopPropagation()
                              toggleSelected(row.caseId)
                            }}
                          />
                        ) : null}
                        <div className={`ec-dot ${EXEC_DOT_MAP[row.status]}`} />
                        <div className="ec-info">
                          <div className="ec-case-title-row">
                            <div
                              className="ec-cid"
                              onMouseEnter={(e) => {
                                if (caseIdHideTimer.current) clearTimeout(caseIdHideTimer.current)
                                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                                setCaseIdTooltip({ caseId: row.caseId, x: rect.left, y: rect.bottom + 6 })
                              }}
                              onMouseLeave={() => {
                                caseIdHideTimer.current = setTimeout(() => setCaseIdTooltip(null), 300)
                              }}
                            >
                              {row.case.caseKey ?? row.case.id}
                            </div>
                            <div className="ec-cnm">{row.case.title}</div>
                          </div>
                          <div className="ec-cby">{row.assignee}</div>
                        </div>
                        <div className="ec-case-right">
                          <span className={`pill ec-status-pill ${EXEC_PILL_MAP[row.status]}`} style={{ fontSize: 9, padding: '1px 5px' }}>
                            {EXEC_PILL_LABEL[row.status].replace(/^[✓✗⊘○→]\s*/, '')}
                          </span>
                          {row.comments > 0 ? <span className="ec-cmt-badge">{row.comments}</span> : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              })
            )}
          </div>
        </div>

        <div className="resizer-v" data-resize="run-list" data-min="475" data-max-half="true" />

        {edVisible ? (
          <div className={`ed-pane tr-detail panel${edFullscreen ? ' fs' : ''}`}>
            <ExecDetailPane
              projectId={activeProject.id}
              runId={currentRun?.id}
              getStepSnapshotId={getStepSnapshotId}
              caseData={active}
              execution={activeEx}
              executionLog={currentRun.executionLog ?? []}
              linkedRequirements={caseLinkedRequirements}
              tab={edTab}
              onTab={(tab) => {
                setEdTab(tab)
                if (resolvedCaseId) rememberRunCaseTab(resolvedCaseId, tab as RunCaseDetailTab)
              }}
              projectKey={activeProject.key}
              onNav={navCase}
              onResult={setResult}
              onClear={clearResult}
              onStepR={(stepId, r) => setStepR(resolvedCaseId, stepId, r)}
              onAddStepComment={(stepId, body) => addStepComment(resolvedCaseId, stepId, body)}
              onAddGeneralComment={(body) => addGeneralComment(resolvedCaseId, body)}
              onJiraDefectLinked={(defectId, defect) => {
                if (defect) ingestDefect(defect)
                if (!currentRun || !resolvedCaseId) return
                registerDefectOnExecution(currentRun.id, resolvedCaseId, defectId)
              }}
              getDefect={getDefect}
              canMutateDefects={canMutateDefects}
              onAssigneeChange={(name) => void assignRunCases([resolvedCaseId], name)}
              onSaveResultNotes={(notes) => updateExecution(resolvedCaseId, { resultNotes: notes })}
              onOpenShortcuts={openHelp}
              onClose={() => setEdVisible(false)}
              onToggleFs={() => setEdFullscreen((v) => !v)}
              fullscreen={edFullscreen}
              sealed={isRunSealed}
              autoAdvance={autoAdvance}
              onToggleAutoAdvance={setAutoAdvance}
              readOnlyAssignee={!canMutateCaseAssignee}
            />
          </div>
        ) : null}
          </div>
        </div>
      </div>
      <CreateRunModal open={createOpen} onClose={() => setCreateOpen(false)} />
      <EditRunModal open={editOpen} run={currentRun} onClose={() => setEditOpen(false)} />
      <AddCasesToRunModal
        open={addCasesOpen}
        runId={currentRun?.id}
        onClose={() => setAddCasesOpen(false)}
      />
      {exportDrawer}
      {rerunModal}
      {closeConfirmDialog}
      {deleteRunConfirmDialog}
      {runHistoryDialogEl}
      <ConfirmDialog
        open={deleteFilterConfirmId !== null}
        title="Delete saved filter?"
        message={
          <>
            Delete the saved filter{' '}
            <strong>
              {savedRunFilters.find((f) => f.id === deleteFilterConfirmId)?.name ?? ''}
            </strong>
            ? This cannot be undone.
          </>
        }
        confirmLabel="Delete"
        severity="danger"
        onConfirm={() => {
          if (deleteFilterConfirmId) deleteSavedFilter(deleteFilterConfirmId)
          setDeleteFilterConfirmId(null)
        }}
        onCancel={() => setDeleteFilterConfirmId(null)}
      />
      <ConfirmDialog
        open={archiveConfirmOpen}
        title="Archive test run"
        message={
          currentRun
            ? `Archive "${currentRun.name}"? It is hidden from the run list and kept permanently. You can unarchive it later from Archived.`
            : ''
        }
        confirmLabel="Archive"
        severity="warning"
        icon="ti-archive"
        onConfirm={() => {
          if (currentRun) {
            archiveRun(currentRun.id)
            router.push(testRunPath(activeProject.key))
          }
          setArchiveConfirmOpen(false)
        }}
        onCancel={() => setArchiveConfirmOpen(false)}
      />
      <PromptDialog
        open={renameRunFilter != null}
        title="Rename saved filter"
        label="Filter name"
        initialValue={renameRunFilter?.name ?? ''}
        onConfirm={(name) => {
          if (renameRunFilter) renameSavedFilter(renameRunFilter.id, name)
          setRenameRunFilter(null)
        }}
        onCancel={() => setRenameRunFilter(null)}
      />
      {caseIdTooltip ? (() => {
        const c = getCase(caseIdTooltip.caseId) ?? (currentRun ? caseFromRunSnapshot(currentRun, caseIdTooltip.caseId) : undefined)
        if (!c) return null
        const caseHref = testCasePath(activeProject.key, c.caseKey)
        return (
          <div
            style={{
              position: 'fixed',
              top: caseIdTooltip.y,
              left: caseIdTooltip.x,
              zIndex: 300,
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderRadius: 6,
              boxShadow: '0 4px 16px rgba(0,0,0,.18)',
              padding: '8px 10px',
              fontSize: 11.5,
              minWidth: 210,
              pointerEvents: 'auto',
            }}
            onMouseEnter={() => {
              if (caseIdHideTimer.current) clearTimeout(caseIdHideTimer.current)
            }}
            onMouseLeave={() => {
              caseIdHideTimer.current = setTimeout(() => setCaseIdTooltip(null), 300)
            }}
          >
            <div style={{ marginBottom: 6 }}>
              <span style={{ color: 'var(--text3)', fontSize: 11 }}>Go to test case: </span>
              <a
                href={caseHref}
                onClick={(e) => { e.preventDefault(); router.push(caseHref) }}
                style={{ color: 'var(--accent)', fontWeight: 600, fontSize: 11, textDecoration: 'none' }}
              >
                {c.caseKey ?? c.id}
              </a>
            </div>
            {c.createdAt ? (
              <div style={{ display: 'flex', gap: 6, fontSize: 11, marginBottom: 3 }}>
                <span style={{ color: 'var(--text3)', minWidth: 88 }}>Created:</span>
                <span style={{ color: 'var(--text2)' }}>{formatRelativeTime(c.createdAt)}</span>
              </div>
            ) : null}
            <div style={{ display: 'flex', gap: 6, fontSize: 11 }}>
              <span style={{ color: 'var(--text3)', minWidth: 88 }}>Last modified:</span>
              <span style={{ color: 'var(--text2)' }}>{formatRelativeTime(c.updatedAt)}</span>
            </div>
          </div>
        )
      })() : null}
    </div>
  )
}

/**
 * Run-level assignment (Task 9 extension) — distinct from per-case assignee.
 * Real runs only: the picker source (project members) and the write path
 * both require a server-backed run/project, so this renders nothing for a
 * local/demo run.
 */
function RunAssigneesControl({ projectId, run }: { projectId: string; run: DemoRun }) {
  const { setRunAssignees } = useFresh()
  const [open, setOpen] = useState(false)
  const [members, setMembers] = useState<RealProjectMember[] | null>(null)
  const [loadingMembers, setLoadingMembers] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pending, setPending] = useState<Set<string>>(new Set())
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  if (!isRealId(run.id)) return null

  const assignees = run.assignees ?? []

  function openPicker() {
    setPending(new Set(assignees.map((a) => a.userId)))
    setOpen(true)
    if (members === null && !loadingMembers) {
      setLoadingMembers(true)
      fetchRealProjectMembers(projectId)
        .then(setMembers)
        .catch(() => setMembers([]))
        .finally(() => setLoadingMembers(false))
    }
  }

  async function save() {
    setSaving(true)
    try {
      await setRunAssignees(run.id, [...pending])
    } finally {
      setSaving(false)
      setOpen(false)
    }
  }

  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'inline-block' }}>
      <button
        type="button"
        className="btn btn-neutral btn-sm"
        onClick={() => (open ? setOpen(false) : openPicker())}
        title="Set who owns this run"
      >
        <i className="ti ti-users" style={{ fontSize: 12 }} />
        {assignees.length === 0
          ? 'Unassigned'
          : assignees.length === 1
          ? assignees[0]!.name
          : `${assignees[0]!.name} +${assignees.length - 1}`}
        <i className="ti ti-chevron-down" style={{ fontSize: 9, opacity: 0.6 }} />
      </button>
      {open ? (
        <div
          className="tr-more-dd open"
          style={{ minWidth: 220, maxHeight: 280, overflowY: 'auto', padding: 6 }}
        >
          {loadingMembers ? (
            <div style={{ fontSize: 12, color: 'var(--text2)', padding: '6px 8px' }}>Loading members…</div>
          ) : !members || members.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text2)', padding: '6px 8px' }}>No project members yet — add some in Admin → Roles.</div>
          ) : (
            members.map((m) => {
              const checked = pending.has(m.id)
              return (
                <label
                  key={m.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 8px',
                    fontSize: 12.5,
                    cursor: 'pointer',
                    borderRadius: 6,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => {
                      setPending((prev) => {
                        const next = new Set(prev)
                        if (checked) next.delete(m.id)
                        else next.add(m.id)
                        return next
                      })
                    }}
                  />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.name}</span>
                </label>
              )
            })
          )}
          <div className="tr-more-sep" />
          <button
            type="button"
            className="btn btn-p btn-sm"
            style={{ width: '100%', justifyContent: 'center' }}
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      ) : null}
    </div>
  )
}

function ExecDetailPane({
  projectId,
  runId,
  getStepSnapshotId,
  caseData,
  execution,
  executionLog,
  linkedRequirements,
  tab,
  onTab,
  onNav,
  onResult,
  onClear,
  onStepR,
  onAddStepComment,
  onAddGeneralComment,
  projectKey,
  onJiraDefectLinked,
  getDefect,
  canMutateDefects,
  onAssigneeChange,
  onSaveResultNotes,
  onOpenShortcuts,
  onClose,
  onToggleFs,
  fullscreen,
  sealed,
  autoAdvance,
  onToggleAutoAdvance,
  readOnlyAssignee,
}: {
  projectId: string
  runId: string | undefined
  getStepSnapshotId: (runId: string, caseId: string, stepId: string) => string | undefined
  caseData: Case
  execution?: { status: ExecStatus; stepResults: Record<string, ExecStatus>; defects?: string[]; assignee?: string; resultNotes?: string }
  executionLog?: ExecutionLogEntry[]
  linkedRequirements: import('../data/demo-model').Requirement[]
  tab: EdTab
  onTab: (t: EdTab) => void
  onNav: (dir: number) => void
  onResult: (r: ExecStatus) => void
  onClear: () => void
  onStepR: (stepId: string, r: ExecStatus) => void
  onAddStepComment: (stepId: string, body: string) => void
  onAddGeneralComment: (body: string) => void
  projectKey: string
  onJiraDefectLinked: (defectId: string, defect?: import('../data/demo-model').Defect) => void
  getDefect: (defectId: string) => import('../data/demo-model').Defect | undefined
  canMutateDefects: boolean
  onAssigneeChange: (name: string) => void
  onSaveResultNotes: (notes: string) => void
  onOpenShortcuts: () => void
  onClose: () => void
  onToggleFs: () => void
  fullscreen: boolean
  sealed: boolean
  autoAdvance: boolean
  onToggleAutoAdvance: (value: boolean) => void
  readOnlyAssignee?: boolean
}) {
  const { currentActor } = useFresh()
  const { byId: userDirectoryById } = useUserDirectory(isRealId(projectId) ? projectId : undefined)
  const status = execution?.status ?? 'Not run'
  const statusClass = EXEC_PILL_MAP[status]
  const statusLabel = EXEC_STATUS_LABEL[status]
  const currentAssignee = normalizeAssigneeName(execution?.assignee ?? caseData.assignee)
  const [generalDraft, setGeneralDraft] = useState('')
  const [stepDrafts, setStepDrafts] = useState<Record<string, string>>({})
  const [customFieldsOpen, setCustomFieldsOpen] = useState(true)
  const [notesOpen, setNotesOpen] = useState(false)
  const [notesDraft, setNotesDraft] = useState(execution?.resultNotes ?? '')
  const scrollToStepRef = useRef<string | null>(null)

  const defectMutationHint = sealed
    ? 'This run is sealed — defect changes are disabled.'
    : 'Link or create a Jira issue for this execution. Local create and link-existing are no longer available.'

  useEffect(() => {
    setNotesDraft(execution?.resultNotes ?? '')
    setNotesOpen(!!(execution?.resultNotes))
  }, [execution?.resultNotes, caseData.id])

  useEffect(() => {
    if (tab !== 'details') return
    const stepId = scrollToStepRef.current
    if (!stepId) return
    scrollToStepRef.current = null
    setTimeout(() => {
      document.getElementById(`step-${stepId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 50)
  }, [tab])

  const allComments = useMemo(() => {
    const items: { kind: 'step' | 'general'; stepId?: string; stepNum?: number; stepTitle?: string; author: string; createdAt: string; body: string }[] = []
    caseData.steps.forEach((s, i) => {
      s.comments.forEach((c) => {
        items.push({ kind: 'step', stepId: s.id, stepNum: i + 1, stepTitle: s.action, author: c.author, createdAt: c.createdAt, body: c.body })
      })
    })
    caseData.generalComments.forEach((c) => {
      items.push({ kind: 'general', author: c.author, createdAt: c.createdAt, body: c.body })
    })
    return items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  }, [caseData])

  function saveGeneralComment() {
    const body = generalDraft.trim()
    if (!body) return
    onAddGeneralComment(body)
    setGeneralDraft('')
  }

  function saveStepComment(stepId: string) {
    const body = (stepDrafts[stepId] ?? '').trim()
    if (!body) return
    onAddStepComment(stepId, body)
    setStepDrafts((d) => ({ ...d, [stepId]: '' }))
  }

  return (
    <>
      <div className="ed-hd">
        <div className="ed-top">
          <div>
            <div className="ed-id">{caseData.caseKey ?? caseData.id}</div>
            <div className="ed-ttl">{caseData.title}</div>
          </div>
          <div style={{ display: 'flex', gap: 4, flexShrink: 0, marginLeft: 8, alignItems: 'center' }}>
            <button type="button" className="btn btn-neutral btn-xs" onClick={() => onNav(-1)}>
              <i className="ti ti-arrow-up" style={{ fontSize: 11 }} /> Prev
            </button>
            <button type="button" className="btn btn-neutral btn-xs" onClick={() => onNav(1)}>
              Next <i className="ti ti-arrow-down" style={{ fontSize: 11 }} />
            </button>
            <button type="button" className="ed-fs-btn" onClick={onToggleFs} title="Toggle fullscreen">
              <i className={`ti ${fullscreen ? 'ti-minimize' : 'ti-maximize'}`} />
            </button>
            <button type="button" className="ed-close-btn" onClick={onClose} title="Close panel">
              <i className="ti ti-x" />
            </button>
          </div>
        </div>
        <div className="ed-mt">
          <span className={`pri ${PRI_MAP[PRIORITY_TO_LEGACY[caseData.priority]]}`}>{caseData.priority}</span>
          {(caseData.tags ?? []).slice(0, 2).map((t) => <span key={t} className="tag">{t}</span>)}
          <span style={{ fontSize: 11, color: 'var(--text2)' }}>Assigned: <strong>{displayAssigneeName(execution?.assignee ?? caseData.assignee)}</strong></span>
          <span style={{ marginLeft: 'auto' }}>
            <span className={`pill ${statusClass}`}><span className="pill-dot" />{statusLabel}</span>
          </span>
        </div>
      </div>

      <div className="ed-tab-bar" role="tablist" aria-label="Execution detail">
        {ED_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`ed-tab${tab === t.id ? ' on' : ''}`}
            onClick={() => onTab(t.id)}
          >
            {t.label}
            {t.id === 'comments' && commentCount(caseData) > 0 ? <span className="ed-tab-badge">{commentCount(caseData)}</span> : null}
          </button>
        ))}
      </div>

      <div className={`ed-tp${tab === 'details' ? ' on' : ''}`}>
        <div style={{ marginBottom: 10 }}>
          <div className="ed-sl">Assigned to</div>
          {sealed || readOnlyAssignee ? (
            <div style={{ fontSize: 12, marginTop: 4 }}>{displayAssigneeName(execution?.assignee ?? caseData.assignee)}</div>
          ) : (
            <select
              value={currentAssignee ?? ''}
              onChange={(e) => onAssigneeChange(e.target.value)}
              style={{ fontSize: 11.5, padding: '2px 4px', borderRadius: 3, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', maxWidth: '100%', marginTop: 4 }}
            >
              <option value="">Unassigned</option>
              {TEAM_USERS.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
          )}
        </div>
        <div className="ed-custom-fields">
          <button
            type="button"
            className="ed-custom-fields-hd"
            aria-expanded={customFieldsOpen}
            onClick={() => setCustomFieldsOpen((v) => !v)}
          >
            <i className={`ti ${customFieldsOpen ? 'ti-chevron-down' : 'ti-chevron-right'}`} style={{ fontSize: 10 }} aria-hidden />
            <span>Custom Fields</span>
          </button>
          {customFieldsOpen && (
            <div className="ed-custom-fields-body">
              <div className="ed-meta-grid">
                <div><div className="ed-ml">Priority</div><div className="ed-mv"><span className={`pri ${PRI_MAP[PRIORITY_TO_LEGACY[caseData.priority]]}`}>{caseData.priority}</span></div></div>
                <div><div className="ed-ml">Type</div><div className="ed-mv">{caseData.type}</div></div>
                <div><div className="ed-ml">Last result</div><div className="ed-mv">{statusLabel}</div></div>
              </div>
            </div>
          )}
        </div>
        <div className="ed-precond">
          <div className="ed-sl">Preconditions</div>
          <div className="ed-pt"><RichTextView source={caseData.preconditions} /></div>
        </div>
        {caseData.steps.map((s, n) => {
          const sr = execution?.stepResults[s.id] ?? 'Not run'
          const stepSnapshotId = runId ? getStepSnapshotId(runId, caseData.id, s.id) : undefined
          return (
            <div key={s.id} id={`step-${s.id}`} className="esc">
              <div className="esc-hd">
                <span className="esc-n">Step {n + 1}</span>
                <span className="esc-ttl">{s.action.length > 52 ? `${s.action.slice(0, 52)}…` : s.action}</span>
                <div className="esc-btns" role="group" aria-label={`Step ${n + 1} result`}>
                  {(['Passed', 'Failed', 'Blocked', 'Skipped'] as const).map((r) => (
                    <button
                      key={r}
                      type="button"
                      aria-pressed={sr === r}
                      aria-label={`Step ${n + 1}: ${r}`}
                      disabled={sealed}
                      className={`srb srb-${r[0].toLowerCase()}${sr === r ? ' on' : ''}${sealed ? ' disabled' : ''}`}
                      onClick={() => !sealed && onStepR(s.id, r)}
                    >
                      {r[0].toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>
              <div className="esc-body">
                <div className="esc-act"><RichTextView source={s.action} /></div>
                <div className="esc-exp">Expected: <RichTextView source={s.expected} className="rtf-inline" /></div>
                {s.comments.map((c) => (
                  <div key={c.id} className="esc-cmt-item">
                    <strong>{c.author}</strong>: {c.body}
                    <span className="esc-cmt-time">{formatRelativeTime(c.createdAt)}</span>
                  </div>
                ))}
                {!sealed ? (
                  <div className="esc-cmt-add">
                    <textarea
                      className="esc-cmt"
                      rows={2}
                      style={{ resize: 'vertical' }}
                      placeholder="Add step comment…"
                      value={stepDrafts[s.id] ?? ''}
                      onChange={(e) => setStepDrafts((d) => ({ ...d, [s.id]: e.target.value }))}
                    />
                    <button type="button" className="btn btn-p" style={{ fontSize: 10, padding: '2px 6px', marginTop: 4 }} onClick={() => saveStepComment(s.id)}>
                      Save
                    </button>
                  </div>
                ) : null}
                {stepSnapshotId ? (
                  <div style={{ marginTop: 6 }}>
                    <EntityAttachmentsPanel
                      compact
                      readOnly={sealed}
                      projectId={projectId}
                      entityType="run_step_result"
                      entityId={stepSnapshotId}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          )
        })}
        <div className="ed-result-info">
          <div
            className="ed-result-info-hd"
            onClick={() => setNotesOpen((v) => !v)}
          >
            <i className={`ti ${notesOpen ? 'ti-chevron-down' : 'ti-chevron-right'}`} style={{ fontSize: 10 }} />
            <span>Result information</span>
            {execution?.resultNotes ? <span className="ed-result-info-dot" /> : null}
          </div>
          {notesOpen && (
            <div className="ed-result-info-body">
              {sealed ? (
                <div className="ed-pt" style={{ whiteSpace: 'pre-wrap' }}>{execution?.resultNotes || <em style={{ color: 'var(--text3)' }}>No notes</em>}</div>
              ) : (
                <>
                  <textarea
                    className="esc-cmt"
                    rows={3}
                    placeholder="Add execution notes, observations, or evidence…"
                    value={notesDraft}
                    onChange={(e) => setNotesDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-p"
                    style={{ fontSize: 10, padding: '2px 6px', marginTop: 4 }}
                    onClick={() => onSaveResultNotes(notesDraft)}
                    disabled={notesDraft === (execution?.resultNotes ?? '')}
                  >
                    Save
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div className={`ed-tp${tab === 'comments' ? ' on' : ''}`}>
        {allComments.length === 0 ? (
          <div style={{ padding: 12, color: 'var(--text3)', fontSize: 12 }}>No comments yet.</div>
        ) : (
          allComments.map((c, i) => (
            <div key={i} className="ed-act-item">
              <div className="ed-act-av" style={{ background: '#2E7D32' }}>{c.author.slice(0, 2).toUpperCase()}</div>
              <div className="ed-act-body">
                {c.kind === 'step' && c.stepId ? (
                  <div
                    className="ed-cmt-step-lbl ed-cmt-step-link"
                    onClick={() => {
                      scrollToStepRef.current = c.stepId!
                      onTab('details')
                    }}
                    title="Go to step"
                  >
                    ↗ Step {c.stepNum}: {c.stepTitle && c.stepTitle.length > 40 ? `${c.stepTitle.slice(0, 40)}…` : c.stepTitle}
                  </div>
                ) : (
                  <div className="ed-cmt-step-lbl">General comment</div>
                )}
                <strong>{c.author}</strong>: {c.body}
                <div className="ed-act-time">{formatRelativeTime(c.createdAt)}</div>
              </div>
            </div>
          ))
        )}
        {!sealed ? (
          <div style={{ marginTop: 8, padding: '0 4px' }}>
            <textarea className="ed-comment-input" placeholder="Add a general comment…" value={generalDraft} onChange={(e) => setGeneralDraft(e.target.value)} />
            <div style={{ marginTop: 4, textAlign: 'right' }}>
              <button type="button" className="btn btn-p" style={{ fontSize: 11, padding: '2px 8px' }} onClick={saveGeneralComment}>Save comment</button>
            </div>
          </div>
        ) : null}
      </div>

      <div className={`ed-tp${tab === 'defects' ? ' on' : ''}`}>
        <div className="ed-defects" style={{ minWidth: 0 }}>
          <div style={{ fontSize: 11, color: canMutateDefects ? 'var(--text2)' : 'var(--text3)', marginBottom: 8 }}>
            {defectMutationHint}
          </div>
          {canMutateDefects && runId && isRealId(runId) && isRealId(caseData.id) ? (
            <JiraLinkCreatePanel
              projectId={projectId}
              itemType="defects"
              runContext={{ testRunId: runId, testCaseId: caseData.id }}
              onLinked={({ defectId, defect }) => {
                if (defectId) onJiraDefectLinked(defectId, defect ? realDefectToLocal(defect) : undefined)
              }}
            />
          ) : null}
          <LinkedJiraIssuesTable
            userId={currentActor?.id}
            catalogHref={`/${projectKey}/defects`}
            catalogLabel="All defects"
            rows={(execution?.defects ?? []).flatMap((d) => {
              const defect = getDefect(d)
              if (defect) {
                return [defectToLinkedRow(defect, projectKey, {
                  linkedBy: defect.createdBy
                    ? resolveActorName(userDirectoryById, defect.createdBy)
                    : null,
                })]
              }
              return [{
                id: d,
                key: d,
                summary: DEFECT_NAMES[d] ?? 'Linked defect',
                issueType: null,
                testlaneHref: `/${projectKey}/defects`,
              }]
            })}
            empty="No defects linked to this execution yet."
          />
        </div>
      </div>

      <div className={`ed-tp${tab === 'requirements' ? ' on' : ''}`}>
        <div style={{ padding: '8px 10px', minWidth: 0 }}>
          <div className="ed-sl" style={{ marginBottom: 6 }}>Linked requirements (from test case)</div>
          <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 8 }}>
            View-only — manage requirements on the test case.
          </div>
          <LinkedJiraIssuesTable
            userId={currentActor?.id}
            catalogHref={`/${projectKey}/requirements`}
            catalogLabel="All requirements"
            rows={linkedRequirements.map((req) =>
              requirementToLinkedRow(req, projectKey, {
                linkedBy: req.createdBy ? resolveActorName(userDirectoryById, req.createdBy) : null,
              }),
            )}
            empty="Link requirements to this test case from the Test Cases module. Requirements appear here read-only during execution."
          />
        </div>
      </div>

      <div className={`ed-tp${tab === 'history' ? ' on' : ''}`}>
        {(() => {
          const entries = (executionLog ?? [])
            .filter((e) => e.caseId === caseData.id)
            .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
          if (entries.length === 0) {
            return <div style={{ padding: 12, color: 'var(--text3)', fontSize: 12 }}>No execution history yet.</div>
          }
          return entries.map((e) => (
            <div key={e.id} className="ed-hist-item">
              <div
                className="ed-hist-dot"
                style={{
                  background:
                    e.event === 'created' ? 'var(--accent)' :
                    e.to === 'Passed' ? 'var(--pass)' :
                    e.to === 'Failed' ? 'var(--fail)' :
                    e.to === 'Blocked' ? 'var(--block)' :
                    'var(--text3)',
                }}
              />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--text)' }}>
                  {e.event === 'created' ? 'Record was created' : `${e.from} → ${e.to}`}
                </div>
                <div style={{ fontSize: 10.5, color: 'var(--text3)' }}>
                  <UserNameDisplay name={e.by} inactive={e.byInactive} />
                  {' · '}
                  <span title={formatAuditTimestampTitle(e.at)}>{formatAuditTimestamp(e.at)}</span>
                </div>
              </div>
            </div>
          ))
        })()}
      </div>

      <div className="ed-foot">
        <span className="ed-rl">Result:</span>
        <div className="ed-rbs" role="group" aria-label="Case result">
          {(['Passed', 'Failed', 'Blocked', 'Skipped'] as const).map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={status === r}
              aria-label={RMB_LABEL[r]}
              disabled={sealed}
              className={`rmb ${RMB_CLASS[r]}${status === r ? ' on' : ''}${sealed ? ' disabled' : ''}`}
              onClick={() => !sealed && onResult(r)}
            >
              <i className={`ti ${RMB_ICON[r]}`} style={{ fontSize: 14 }} aria-hidden />
              {RMB_LABEL[r]}
            </button>
          ))}
        </div>
        {!sealed ? (
          <button type="button" onClick={onClear} className="btn btn-ghost btn-sm ed-clear-btn" title="Reset to Not run">
            Clear
          </button>
        ) : null}
      </div>
      <div className="sc-bar">
        <div className="sc-h"><span className="kbd">P</span>Pass</div>
        <div className="sc-h"><span className="kbd">F</span>Fail</div>
        <div className="sc-h"><span className="kbd">B</span>Blocked</div>
        <div className="sc-h"><span className="kbd">S</span>Skipped</div>
        <div className="sc-h"><span className="kbd">0</span>Clear</div>
        <div className="sc-h"><span className="kbd">D</span>Defect</div>
        <div className="sc-h"><span className="kbd">↑/↓</span>Navigate</div>
        <label className="sc-h" style={{ marginLeft: 'auto', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={autoAdvance}
            onChange={(e) => onToggleAutoAdvance(e.target.checked)}
            style={{ marginRight: 4 }}
          />
          Auto-advance
        </label>
        <div className="sc-h">
          <button type="button" className="kbd sc-kbd-btn" onClick={onOpenShortcuts} aria-label="Keyboard shortcuts">?</button>
          &nbsp;Shortcuts
        </div>
      </div>
    </>
  )
}
