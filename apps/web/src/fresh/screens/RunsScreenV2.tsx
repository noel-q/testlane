'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams, usePathname } from 'next/navigation'
import { useFresh } from '../data/FreshProvider'
import { slugToCaseKey, testRunCasePath, testRunPath } from '../lib/project-routes'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import {
  fetchRealRunMembershipDetail,
  fetchRealRunMembershipsPage,
  fetchRealRunSummaries,
  fetchRealRunSummary,
  locateRealRunMembership,
  toExecStatus,
  toRealResultStatus,
  type RealRunMembershipListItem,
  type RealRunMembershipsPage,
  type RealRunSummary,
  type RealRunSummaryItem,
  type RunMembershipFilters,
} from '@/lib/testlane/run-client'
import { ScreenLoading } from '../components/ScreenLoading'
import { FreshTopbar } from '../components/FreshTopbar'
import { TestRunsTopbar } from '../components/TestRunsTopbar'
import { CreateRunModal } from '../components/CreateRunModal'
import { EditRunModal } from '../components/EditRunModal'
import { AddCasesToRunModal } from '../components/AddCasesToRunModal'
import { CreateRerunModal } from '../components/CreateRerunModal'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { RecycleBinView } from '../components/recycle-bin/RecycleBinView'
import { runPolicyBlockedTitles, useRealProjectRole } from '../hooks/useRealProjectRole'
import { useMe } from '../hooks/useMe'
import { useConfirmUnsaved, useGuardedRouter } from '../components/UnsavedChangesGuard'
import { useUiPreferences } from '../hooks/useUiPreferences'
import { fetchRealCasesCustomFieldValues, type CustomFieldValueMap } from '@/lib/testlane/custom-field-client'
import { ExportDrawer, type ExportDrawerContext } from '../components/ExportDrawer'
import { RunTitleSwitcher } from '../components/runs-v2/RunTitleSwitcher'
import { RunBrowserOverlay } from '../components/runs-v2/RunBrowserOverlay'
import { RunSummarySection } from '../components/runs-v2/RunSummarySection'
import { RunCaseFilters } from '../components/runs-v2/RunCaseFilters'
import { useSessionUser } from '@/lib/testlane/user-directory'
import { RunCaseTable } from '../components/runs-v2/RunCaseTable'
import { ExecutionSidePanel } from '../components/runs-v2/ExecutionSidePanel'
import { useProjectMemberOptions, type ProjectMemberOption } from '../components/runs-v2/useProjectMemberOptions'
import { clearRunFilters, isEmpty as runFiltersEmpty, readRunFilters, writeRunFilters } from '../components/runs-v2/run-filter-storage'
import { type ExecStatus, type ExportFormatChoice } from '../data/demo-model'
import {
  EMPTY_RUN_FILTERS,
  runBrowserFilterOptions,
  type RunBrowserKind,
  type RunBrowserState,
  type RunPageSize,
  type RunsV2Filters,
} from '../components/runs-v2/types'

const EMPTY_PAGE: RealRunMembershipsPage = {
  memberships: [],
  total: 0,
  hasMore: false,
  folderCounts: {},
  unfiledCount: 0,
}

const STATUS_TO_EXEC: Record<RealRunMembershipListItem['status'], ExecStatus> = {
  not_run: 'Not run',
  pass: 'Passed',
  fail: 'Failed',
  blocked: 'Blocked',
  skip: 'Skipped',
}

function toServerFilters(filters: RunsV2Filters): RunMembershipFilters {
  return {
    ...(filters.quickStatus !== 'all' ? { quickStatus: filters.quickStatus } : {}),
    ...(filters.result ? { result: filters.result } : {}),
    ...(filters.assignedTo ? { assignedTo: filters.assignedTo } : {}),
    ...(filters.priority ? { priority: filters.priority } : {}),
    ...(filters.type ? { type: filters.type } : {}),
    ...(filters.q.trim() ? { q: filters.q.trim() } : {}),
  }
}

export function RunsScreenV2() {
  const router = useGuardedRouter()
  const confirmUnsaved = useConfirmUnsaved()
  const pathname = usePathname()
  const params = useParams<{ projectKey?: string; runKey?: string; caseKey?: string }>()
  const {
    activeProject,
    activeProjectDataLoading,
    activeFolders,
    activeRuns,
    activeCases,
    state,
    dispatch,
    currentActor,
    setCurrentRun,
    duplicateRun,
    archiveRun,
    unarchiveRun,
    recycleBinRows,
    fetchRecycleBin,
    sealRun,
    unsealRun,
    deleteRun,
    registerRunMembershipPage,
    registerRunMembershipDetail,
    getCase,
    ensureCasesLoaded,
    updateExecution,
    assignRunCases,
    addStepComment,
    addGeneralComment,
    activeRequirements,
    adminSettings,
    registerDefectOnExecution,
    getDefect,
    ingestDefect,
  } = useFresh()
  const runKey = params.runKey
  const caseKey = params.caseKey ? slugToCaseKey(params.caseKey) : undefined
  const urlProjectKey = pathname.split('/').filter(Boolean)[0]?.toUpperCase() ?? ''
  const projectMismatch = !!urlProjectKey && urlProjectKey !== activeProject.key.toUpperCase()
  const memberOptions = useProjectMemberOptions(projectMismatch ? undefined : activeProject.id)
  const projectRole = useRealProjectRole(projectMismatch ? undefined : activeProject.id)
  const { canPurgeRuns, canEditRuns, canDeleteRuns, canCreateRuns, canExecuteRuns } = projectRole
  // WI-134: the run policy's courtesy layer; until my-role loads, behave as before (the server stays the authority).
  const policyTitles = runPolicyBlockedTitles(projectRole)
  const canReopenRuns = !projectRole.loaded || projectRole.canReopenRuns
  const canEditRecordedResults = !projectRole.loaded || projectRole.canEditRecordedResults
  const executionNotesDraftRef = useRef<{ testRunCaseId: string; notes: string } | null>(null) // BUG-350: the panel's unsaved note
  const [runRecycleOpen, setRunRecycleOpen] = useState(false)
  const runRecycleRows = recycleBinRows.filter((row) => row.entityType === 'test_run')

  useEffect(() => {
    if (!runRecycleOpen || projectMismatch) return
    void fetchRecycleBin(activeProject.id)
  }, [runRecycleOpen, projectMismatch, activeProject.id, fetchRecycleBin])

  const [summaryPage, setSummaryPage] = useState<RealRunSummaryItem[]>([])
  const [summaryPageLoading, setSummaryPageLoading] = useState(false)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [currentSummary, setCurrentSummary] = useState<RealRunSummary | null>(null)
  // BUG-275: the run whose Close, Re-open, Archive or Unarchive is still saving.
  const [statusSavingRunId, setStatusSavingRunId] = useState<string | null>(null)
  const [currentSummaryLoading, setCurrentSummaryLoading] = useState(false)
  const [page, setPage] = useState<RealRunMembershipsPage>(EMPTY_PAGE)
  const [pageLoading, setPageLoading] = useState(false)
  const [pageError, setPageError] = useState<string | null>(null)
  const [pageSize, setPageSize] = useState<RunPageSize>(250)
  const [offset, setOffset] = useState(0)
  // BUG-162/FU-1: seeded from this tab's stored filters for the run, so a `/tc/` link keeps them.
  // One object for both, so the debounce below doesn't count as a change and fetch again.
  const [filters, setFilters] = useState<RunsV2Filters>(() => readRunFilters(params.projectKey, runKey))
  const [appliedFilters, setAppliedFilters] = useState<RunsV2Filters>(filters)
  const [selectedIds, setSelectedIds] = useState(new Set<string>())
  const [selectedCaseKey, setSelectedCaseKey] = useState<string | null>(caseKey ?? null)
  const [selectedMembership, setSelectedMembership] = useState<RealRunMembershipListItem | null>(null)
  const [membershipDetail, setMembershipDetail] = useState<Awaited<ReturnType<typeof fetchRealRunMembershipDetail>> | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [autoAdvance, setAutoAdvance] = useState(true)
  const [stepAutoAdvance, setStepAutoAdvance] = useState(true)
  const [autoPassOnAllStepsPassed, setAutoPassOnAllStepsPassed] = useState(false)
  const [expandedStepId, setExpandedStepId] = useState<string | null>(null)
  const [reconcileKey, setReconcileKey] = useState(0)
  const [collapsedFolders, setCollapsedFolders] = useState(new Set<string>())
  const [browserOpen, setBrowserOpen] = useState(false)
  const [browserWasOpened, setBrowserWasOpened] = useState(false)
  const [browserQuery, setBrowserQuery] = useState('')
  const [debouncedBrowserQuery, setDebouncedBrowserQuery] = useState('')
  // WI-158b (P17): the run browser's Automated/Manual and Source filters, reset when it closes.
  const [browserKind, setBrowserKind] = useState<RunBrowserKind>('all')
  const [browserSource, setBrowserSource] = useState('')
  const [browserState, setBrowserState] = useState<RunBrowserState>({
    runs: [],
    loading: false,
    error: null,
    hasMore: false,
  })
  const [createOpen, setCreateOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [addCasesOpen, setAddCasesOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<ExportFormatChoice | undefined>(undefined)
  const [rerunOpen, setRerunOpen] = useState(false)
  const [execMaximized, setExecMaximized] = useState(false)
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const summaryRequest = useRef(0)
  const browserRequest = useRef(0)
  const runRequest = useRef(0)
  const pageRequest = useRef(0)
  const locateRequest = useRef(0)
  const detailRequest = useRef(0)
  // BUG-285: the project now on screen, for refetches that answer after a switch (a closure's activeProject.id never changes).
  const activeProjectIdRef = useRef(activeProject.id)
  activeProjectIdRef.current = activeProject.id
  const pendingEdgeDirection = useRef<-1 | 1 | null>(null)
  const handledRouteCaseKey = useRef<string | undefined>(undefined)
  const seenRouteIdentity = useRef(`${runKey ?? ''}::${caseKey ?? ''}`)
  const routeIdentity = `${runKey ?? ''}::${caseKey ?? ''}`
  if (seenRouteIdentity.current !== routeIdentity) {
    seenRouteIdentity.current = routeIdentity
    handledRouteCaseKey.current = undefined
  }
  const sessionUserId = useSessionUser()?.id // BUG-330: view settings belong to the signed-in user
  const { prefs, update: updatePrefs } = useUiPreferences(sessionUserId)
  const [pageFieldValues, setPageFieldValues] = useState<Record<string, CustomFieldValueMap>>({})

  const currentLocalRun = useMemo(
    () => activeRuns.find((run) => run.id === currentSummary?.id),
    [activeRuns, currentSummary?.id],
  )
  const members = memberOptions.members
  // The run itself takes writes (the server's run-status rule, Decision 18), confirmed by the server (BUG-276); canMutate adds the role's Execute test runs.
  const runWritable = !!currentSummary
    && currentSummary.status === 'active'
    && !currentSummary.recycledAt
    && !!currentLocalRun && !currentLocalRun.sealed
  const canMutate = runWritable && canExecuteRuns
  const projectCustomFields = useMemo(
    () => adminSettings.customFields
      .filter((field) => activeProject.activeCustomFieldIds.includes(field.id))
      .map((field) => ({ id: field.id, name: field.name })),
    [adminSettings.customFields, activeProject.activeCustomFieldIds],
  )
  const visibleCustomFieldIds = useMemo(() => {
    const visibility = prefs.runTableColumnsByProject[activeProject.id] ?? {}
    return projectCustomFields.filter((field) => visibility[field.id] === true).map((field) => field.id)
  }, [prefs.runTableColumnsByProject, activeProject.id, projectCustomFields])
  const pageCaseIdsKey = page.memberships.map((membership) => membership.testCaseId).join(',')
  const visibleFieldKey = visibleCustomFieldIds.join(',')

  useEffect(() => {
    if (!visibleFieldKey || !pageCaseIdsKey) {
      setPageFieldValues({})
      return
    }
    const projectId = activeProject.id
    const caseIds = pageCaseIdsKey.split(',')
    let cancelled = false
    void fetchRealCasesCustomFieldValues(projectId, caseIds)
      .then((values) => {
        if (!cancelled) setPageFieldValues(values)
      })
      .catch(() => {
        if (!cancelled) setPageFieldValues({})
      })
    return () => {
      cancelled = true
    }
  }, [activeProject.id, pageCaseIdsKey, visibleFieldKey])

  const closeExecutionNow = useCallback(() => {
    detailRequest.current += 1
    setSelectedMembership(null)
    setMembershipDetail(null)
    setDetailError(null)
    setSelectedCaseKey(null)
    setExecMaximized(false)
    if (currentSummary && !projectMismatch) {
      window.history.replaceState(null, '', testRunPath(activeProject.key, currentSummary.runRef))
    }
  }, [currentSummary, projectMismatch, activeProject.key])

  const confirmLeaveExecution = useCallback((proceed: () => void) => {
    const scopeId = selectedMembership ? `run-execution-${selectedMembership.testRunCaseId}` : undefined
    if (!scopeId) {
      proceed()
      return
    }
    if (confirmUnsaved(proceed, { scopeId })) proceed()
  }, [selectedMembership, confirmUnsaved])

  const closeExecution = useCallback(() => {
    confirmLeaveExecution(closeExecutionNow)
  }, [confirmLeaveExecution, closeExecutionNow])

  const openMembership = useCallback((membership: RealRunMembershipListItem) => {
    if (!currentSummary || projectMismatch) return
    const request = ++detailRequest.current
    const projectId = activeProject.id
    const runId = currentSummary.id
    registerRunMembershipPage(runId, [membership])
    setSelectedMembership(membership)
    setSelectedCaseKey(membership.caseRef)
    setMembershipDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    window.history.replaceState(
      null,
      '',
      testRunCasePath(activeProject.key, currentSummary.runRef, membership.caseRef),
    )
    void Promise.all([
      fetchRealRunMembershipDetail(runId, membership.testRunCaseId, projectId),
      ensureCasesLoaded([membership.testCaseId]),
    ])
      .then(([detail]) => {
        if (request !== detailRequest.current || activeProject.id !== projectId) return
        registerRunMembershipDetail(runId, detail)
        setMembershipDetail(detail)
      })
      .catch((error: unknown) => {
        if (request === detailRequest.current) setDetailError(error instanceof Error ? error.message : 'Unable to load this execution.')
      })
      .finally(() => {
        if (request === detailRequest.current) setDetailLoading(false)
      })
  }, [currentSummary, projectMismatch, activeProject.id, activeProject.key, registerRunMembershipPage, registerRunMembershipDetail, ensureCasesLoaded])

  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedFilters(filters), 250)
    return () => window.clearTimeout(timer)
  }, [filters])

  useEffect(() => {
    writeRunFilters(params.projectKey, runKey, appliedFilters)
  }, [params.projectKey, runKey, appliedFilters])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedBrowserQuery(browserQuery), 300)
    return () => window.clearTimeout(timer)
  }, [browserQuery])

  useEffect(() => {
    if (projectMismatch) return
    const request = ++summaryRequest.current
    const projectId = activeProject.id
    setSummaryPageLoading(true)
    setSummaryError(null)
    void fetchRealRunSummaries(projectId, { limit: 100 })
      .then((runs) => {
        if (request !== summaryRequest.current || activeProject.id !== projectId) return
        setSummaryPage(runs)
      })
      .catch((error: unknown) => {
        if (request === summaryRequest.current) setSummaryError(error instanceof Error ? error.message : 'Unable to load runs.')
      })
      .finally(() => {
        if (request === summaryRequest.current) setSummaryPageLoading(false)
      })
  }, [activeProject.id, projectMismatch])

  useEffect(() => {
    if (projectMismatch || runKey || summaryPageLoading || summaryPage.length === 0) return
    const rememberedId = state.currentRunIdByProject?.[activeProject.id]
    const target = summaryPage.find((run) => run.id === rememberedId) ?? summaryPage[0]
    if (target) router.replace(testRunPath(activeProject.key, target.runRef))
  }, [projectMismatch, runKey, summaryPageLoading, summaryPage, state.currentRunIdByProject, activeProject.id, activeProject.key, router])

  useEffect(() => {
    if (projectMismatch || !runKey) {
      setCurrentSummary(null)
      return
    }
    const request = ++runRequest.current
    const projectId = activeProject.id
    setCurrentSummaryLoading(true)
    setSummaryError(null)
    void (async () => {
      const known = summaryPage.find((run) => run.runRef.toLowerCase() === runKey.toLowerCase())
      const resolved = known ?? (await fetchRealRunSummaries(projectId, { q: runKey, limit: 20 }))
        .find((run) => run.runRef.toLowerCase() === runKey.toLowerCase())
      if (!resolved) throw new Error(`Run ${runKey} was not found.`)
      const summary = await fetchRealRunSummary(resolved.id, projectId)
      if (request !== runRequest.current || activeProject.id !== projectId) return
      setCurrentSummary(summary)
    })()
      .catch((error: unknown) => {
        if (request !== runRequest.current) return
        setCurrentSummary(null)
        setSummaryError(error instanceof Error ? error.message : 'Unable to load the selected run.')
      })
      .finally(() => {
        if (request === runRequest.current) setCurrentSummaryLoading(false)
      })
  }, [projectMismatch, runKey, activeProject.id, summaryPage])

  useEffect(() => {
    if (!currentSummary || projectMismatch) return
    // Archived runs are filtered out of `activeRuns`; check the full list so
    // hydrating one cannot retrigger ADD_RUN forever.
    const existing = state.runs.find((run) => run.id === currentSummary.id)
    if (!existing) {
      dispatch({
        type: 'ADD_RUN',
        run: {
          id: currentSummary.id,
          projectId: activeProject.id,
          runKey: currentSummary.runRef,
          name: currentSummary.title,
          description: currentSummary.description ?? undefined,
          planId: currentSummary.testPlanId ?? undefined,
          planName: currentSummary.testPlanTitle ?? undefined,
          due: currentSummary.dueDate ?? undefined,
          createdBy: currentSummary.ownerId ?? undefined,
          createdByName: currentSummary.ownerName ?? undefined,
          createdAt: currentSummary.createdAt,
          sealed: currentSummary.status === 'sealed',
          archivedAt: currentSummary.status === 'archived' ? currentSummary.updatedAt : undefined,
          recycledAt: currentSummary.recycledAt ?? undefined,
          caseOrder: [],
          executions: {},
          executionLog: [],
        },
      })
      return
    }
    // BUG-323: another user may have re-opened or closed the run since the store loaded it, so follow the settled
    // summary; never while this user's own status change is pending (BUG-276). Archived and recycled runs are left alone.
    if (
      (currentSummary.status === 'active' || currentSummary.status === 'sealed')
      && !currentSummary.recycledAt
      && statusSavingRunId !== currentSummary.id
      && existing.sealed !== (currentSummary.status === 'sealed')
    ) {
      dispatch({ type: currentSummary.status === 'sealed' ? 'SEAL_RUN' : 'UNSEAL_RUN', runId: currentSummary.id })
    }
    setCurrentRun(currentSummary.id)
  }, [currentSummary, projectMismatch, state.runs, activeProject.id, dispatch, setCurrentRun, statusSavingRunId])

  useEffect(() => {
    setOffset(0)
    setSelectedIds(new Set())
  }, [currentSummary?.id, appliedFilters, pageSize])

  useEffect(() => {
    detailRequest.current += 1
    setSelectedMembership(null)
    setMembershipDetail(null)
    setDetailError(null)
    setSelectedCaseKey(null)
    setPage(EMPTY_PAGE)
  }, [currentSummary?.id])

  useEffect(() => {
    setExpandedStepId(null)
  }, [selectedMembership?.testRunCaseId])

  useEffect(() => {
    if (projectMismatch || !currentSummary) {
      setPage(EMPTY_PAGE)
      return
    }
    const request = ++pageRequest.current
    const projectId = activeProject.id
    const runId = currentSummary.id
    setPageLoading(true)
    setPageError(null)
    void fetchRealRunMembershipsPage(runId, projectId, {
      limit: pageSize,
      offset,
      filters: toServerFilters(appliedFilters),
    })
      .then((next) => {
        if (request !== pageRequest.current || activeProject.id !== projectId) return
        registerRunMembershipPage(runId, next.memberships)
        setPage(next)
        const edgeDirection = pendingEdgeDirection.current
        if (edgeDirection && next.memberships.length > 0) {
          pendingEdgeDirection.current = null
          openMembership(edgeDirection === 1 ? next.memberships[0]! : next.memberships[next.memberships.length - 1]!)
        }
        if (offset >= next.total && next.total > 0) {
          setOffset(Math.floor((next.total - 1) / pageSize) * pageSize)
        }
      })
      .catch((error: unknown) => {
        if (request === pageRequest.current) setPageError(error instanceof Error ? error.message : 'Unable to load run cases.')
      })
      .finally(() => {
        if (request === pageRequest.current) setPageLoading(false)
      })
  }, [projectMismatch, currentSummary, activeProject.id, pageSize, offset, appliedFilters, reconcileKey, registerRunMembershipPage, openMembership])

  useEffect(() => {
    if (projectMismatch || !currentSummary || !caseKey) return
    if (handledRouteCaseKey.current === caseKey) return
    const request = ++locateRequest.current
    const projectId = activeProject.id
    void locateRealRunMembership(currentSummary.id, projectId, caseKey, {
      limit: pageSize,
      filters: toServerFilters(appliedFilters),
    }).then((location) => {
      if (request !== locateRequest.current || activeProject.id !== projectId) return
      setSelectedCaseKey(caseKey)
      setOffset(location.offset)
    }).catch((error: unknown) => {
      if (request !== locateRequest.current) return
      // BUG-277: a link to a case this tab's stored filters hide clears them; the effect then locates it unfiltered.
      if ((error as { code?: string } | null)?.code === 'MEMBERSHIP_NOT_FOUND' && !runFiltersEmpty(appliedFilters)) {
        clearRunFilters(params.projectKey, runKey)
        setFilters(EMPTY_RUN_FILTERS)
        setAppliedFilters(EMPTY_RUN_FILTERS)
        return
      }
      handledRouteCaseKey.current = caseKey
      setPageError((error as { code?: string } | null)?.code === 'CASE_NOT_IN_RUN' ? `Case ${caseKey} isn't in this run.` : (error as { code?: string } | null)?.code === 'MEMBERSHIP_NOT_FOUND' || !(error instanceof Error) ? `Case ${caseKey} is outside the current filters.` : error.message)
    })
  }, [projectMismatch, currentSummary, caseKey, activeProject.id, pageSize, appliedFilters, params.projectKey, runKey])

  useEffect(() => {
    if (!caseKey || pageLoading || handledRouteCaseKey.current === caseKey) return
    if (selectedMembership?.caseRef === caseKey) {
      handledRouteCaseKey.current = caseKey
      return
    }
    const match = page.memberships.find(
      (membership) => membership.caseRef.toLowerCase() === caseKey.toLowerCase(),
    )
    if (match) {
      openMembership(match)
      handledRouteCaseKey.current = caseKey
    }
  }, [caseKey, pageLoading, page.memberships, selectedMembership?.caseRef, openMembership])

  useEffect(() => {
    if (!browserOpen || projectMismatch) return
    const request = ++browserRequest.current
    const projectId = activeProject.id
    setBrowserState((state) => ({ ...state, runs: [], loading: true, error: null }))
    void fetchRealRunSummaries(projectId, { q: debouncedBrowserQuery || undefined, limit: 100, ...runBrowserFilterOptions(browserKind, browserSource) })
      .then((runs) => {
        if (request !== browserRequest.current || activeProject.id !== projectId) return
        setBrowserState({ runs, loading: false, error: null, hasMore: runs.length === 100 })
      })
      .catch((error: unknown) => {
        if (request === browserRequest.current) setBrowserState({ runs: [], loading: false, error: error instanceof Error ? error.message : 'Unable to search runs.', hasMore: false })
      })
  }, [browserOpen, debouncedBrowserQuery, browserKind, browserSource, activeProject.id, projectMismatch])

  useEffect(() => {
    if (browserOpen) return
    setBrowserKind('all')
    setBrowserSource('')
  }, [browserOpen])

  const loadMoreRuns = useCallback(() => {
    const last = browserState.runs[browserState.runs.length - 1]
    if (!last || browserState.loading) return
    const projectId = activeProject.id
    const request = ++browserRequest.current
    setBrowserState((state) => ({ ...state, loading: true }))
    void fetchRealRunSummaries(projectId, {
      q: debouncedBrowserQuery || undefined,
      limit: 100,
      before: last.createdAt,
      beforeId: last.id,
      ...runBrowserFilterOptions(browserKind, browserSource),
    }).then((runs) => {
      if (request !== browserRequest.current || activeProject.id !== projectId) return
      const seen = new Set(browserState.runs.map((run) => run.id))
      const additions = runs.filter((run) => !seen.has(run.id))
      setBrowserState((state) => ({
        runs: [...state.runs, ...additions],
        loading: false,
        error: null,
        hasMore: runs.length === 100 && additions.length > 0,
      }))
    }).catch((error: unknown) => {
      if (request === browserRequest.current) setBrowserState((state) => ({ ...state, loading: false, error: error instanceof Error ? error.message : 'Unable to load more runs.' }))
    })
  }, [browserState.runs, browserState.loading, activeProject.id, debouncedBrowserQuery, browserKind, browserSource])

  const changeFilters = useCallback((next: RunsV2Filters) => {
    setFilters(next)
    setOffset(0)
    closeExecution()
  }, [closeExecution])

  const selectRun = useCallback((run: RealRunSummaryItem) => {
    setBrowserOpen(false)
    setBrowserQuery('')
    setFilters(EMPTY_RUN_FILTERS)
    setAppliedFilters(EMPTY_RUN_FILTERS)
    setOffset(0)
    setSelectedCaseKey(null)
    clearRunFilters(params.projectKey, runKey)
    router.push(testRunPath(activeProject.key, run.runRef))
  }, [activeProject.key, router, params.projectKey, runKey])

  const selectMembership = useCallback((membership: RealRunMembershipListItem) => {
    if (selectedMembership?.testRunCaseId === membership.testRunCaseId) {
      openMembership(membership)
      return
    }
    confirmLeaveExecution(() => openMembership(membership))
  }, [openMembership, selectedMembership, confirmLeaveExecution])

  const patchVisibleMembership = useCallback((
    testCaseId: string,
    patch: Partial<RealRunMembershipListItem>,
  ) => {
    setPage((current) => ({
      ...current,
      memberships: current.memberships.map((membership) =>
        membership.testCaseId === testCaseId ? { ...membership, ...patch } : membership,
      ),
    }))
    setSelectedMembership((current) =>
      current?.testCaseId === testCaseId ? { ...current, ...patch } : current,
    )
    setMembershipDetail((current) =>
      current?.testCaseId === testCaseId ? { ...current, ...patch } : current,
    )
  }, [])

  const reconcileMemberships = useCallback(() => {
    window.setTimeout(() => setReconcileKey((value) => value + 1), 450)
  }, [])

  // VF-40 task-05: the run's ingest job stopped filling it; show its final summary and results. Admins get the jobs link.
  const { me } = useMe()
  const settleIngest = useCallback(() => {
    if (!currentSummary) return
    const projectId = activeProject.id
    const runId = currentSummary.id
    void fetchRealRunSummary(runId, projectId)
      .then((next) => setCurrentSummary((current) => (current?.id === runId ? next : current)))
      .catch(() => undefined)
    reconcileMemberships()
  }, [activeProject.id, currentSummary, reconcileMemberships])

  // BUG-275: settle the status once the PATCH has ended, not on a timer; put the pill back if it failed.
  const settleRunStatus = useCallback((change: Promise<boolean>, previous: RealRunSummary) => {
    const projectId = activeProject.id
    const runId = previous.id
    setStatusSavingRunId(runId)
    void change
      .then((ok) => {
        if (!ok) setCurrentSummary((current) => (current?.id === runId ? previous : current))
        return fetchRealRunSummary(runId, projectId).then((next) => {
          setCurrentSummary((current) => (current?.id === runId ? next : current))
        })
      })
      .catch(() => undefined)
      .finally(() => setStatusSavingRunId((current) => (current === runId ? null : current)))
  }, [activeProject.id])

  const navigateExecution = useCallback((direction: -1 | 1) => {
    if (!selectedMembership) return
    const index = page.memberships.findIndex(
      (membership) => membership.testRunCaseId === selectedMembership.testRunCaseId,
    )
    const targetIndex = index + direction
    if (targetIndex >= 0 && targetIndex < page.memberships.length) {
      confirmLeaveExecution(() => {
        setCollapsedFolders(new Set())
        openMembership(page.memberships[targetIndex]!)
      })
      return
    }
    const nextOffset = offset + direction * pageSize
    if (nextOffset < 0 || nextOffset >= page.total) return
    confirmLeaveExecution(() => {
      pendingEdgeDirection.current = direction
      setCollapsedFolders(new Set())
      setOffset(nextOffset)
    })
  }, [selectedMembership, page.memberships, page.total, offset, pageSize, openMembership, confirmLeaveExecution])

  const setMembershipResult = useCallback((
    membership: RealRunMembershipListItem,
    status: RealRunMembershipListItem['status'],
    advance: boolean,
  ) => {
    if (!canMutate || !currentSummary) return
    // BUG-350: a result the run policy locks is left alone (shortcuts and Auto-pass included): no request, no rollback.
    const current = currentLocalRun?.executions[membership.testCaseId]?.status ?? STATUS_TO_EXEC[membership.status]
    if (current !== 'Not run' && !canEditRecordedResults) return
    // BUG-350: a note typed in the panel for this case goes in the same write as its result.
    const draft = executionNotesDraftRef.current
    const note = draft && draft.testRunCaseId === membership.testRunCaseId ? draft.notes : undefined
    if (note !== undefined) executionNotesDraftRef.current = null
    // BUG-187: the row's own run case; the row changes only when the result was sent.
    const sent = updateExecution(
      membership.testCaseId,
      note !== undefined ? { status: STATUS_TO_EXEC[status], resultNotes: note } : { status: STATUS_TO_EXEC[status] },
      { runId: currentSummary.id, testRunCaseId: membership.testRunCaseId },
    )
    if (!sent) return
    // BUG-459: the server clears the duration on every hand-set result, so the shown detail drops it too.
    patchVisibleMembership(membership.testCaseId, { status, durationMs: null })
    reconcileMemberships()
    if (advance && autoAdvance && status !== 'not_run') {
      // BUG-350: with the note sent, advance after the panel has rendered it saved, so leaving doesn't prompt.
      if (note !== undefined) window.setTimeout(() => navigateExecution(1), 0)
      else navigateExecution(1)
    }
  }, [canMutate, currentSummary, patchVisibleMembership, updateExecution, reconcileMemberships, autoAdvance, navigateExecution, currentLocalRun, canEditRecordedResults])

  const setMembershipAssignee = useCallback(async (
    membership: RealRunMembershipListItem,
    member: ProjectMemberOption | null,
  ) => {
    if (!canMutate) return
    // BUG-244: the row shows the new assignee only once the write is sent, never on a refusal.
    await assignRunCases(
      [membership.testCaseId],
      member?.displayName ?? '',
      {
        userId: member?.userId ?? null,
        onSent: () => patchVisibleMembership(membership.testCaseId, {
          assignedTo: member?.userId ?? null,
          assignedToName: member?.displayName ?? null,
        }),
      },
    )
    reconcileMemberships()
  }, [canMutate, patchVisibleMembership, assignRunCases, reconcileMemberships])

  const setStepResult = useCallback((stepId: string, result: ExecStatus) => {
    if (!canMutate || !selectedMembership || !membershipDetail || !currentSummary) return
    const execution = currentLocalRun?.executions[selectedMembership.testCaseId] ?? {
      status: STATUS_TO_EXEC[membershipDetail.status],
      stepResults: {},
    }
    const nextSteps = { ...execution.stepResults, [stepId]: result }
    const matched = membershipDetail.steps.find(
      (step) => step.originalStepId === stepId || step.stepSnapshotId === stepId,
    )
    if (matched?.originalStepId && matched.originalStepId !== stepId) {
      nextSteps[matched.originalStepId] = result
    }
    if (matched && matched.stepSnapshotId !== stepId) {
      nextSteps[matched.stepSnapshotId] = result
    }
    const sent = updateExecution(
      selectedMembership.testCaseId,
      { stepResults: nextSteps },
      { runId: currentSummary.id, testRunCaseId: selectedMembership.testRunCaseId },
    )
    if (!sent) return
    const realStatus = toRealResultStatus(result)
    const stepStatus = realStatus === 'skipped' ? 'skip' : realStatus
    setMembershipDetail((current) => {
      if (!current) return current
      return {
        ...current,
        steps: current.steps.map((step) =>
          step.originalStepId === stepId || step.stepSnapshotId === stepId
            ? { ...step, status: stepStatus }
            : step,
        ),
      }
    })

    const resolveStep = (step: (typeof membershipDetail.steps)[number]): ExecStatus =>
      nextSteps[step.originalStepId ?? step.stepSnapshotId]
        ?? (step.originalStepId ? nextSteps[step.originalStepId] : undefined)
        ?? nextSteps[step.stepSnapshotId]
        ?? toExecStatus(step.status)

    if (stepAutoAdvance && result !== 'Not run') {
      const currentIndex = membershipDetail.steps.findIndex(
        (step) => step.originalStepId === stepId || step.stepSnapshotId === stepId,
      )
      let nextExpanded: string | null = null
      for (let index = currentIndex + 1; index < membershipDetail.steps.length; index += 1) {
        const step = membershipDetail.steps[index]!
        if (resolveStep(step) === 'Not run') {
          nextExpanded = step.originalStepId ?? step.stepSnapshotId
          break
        }
      }
      setExpandedStepId(nextExpanded)
    }

    if (
      autoPassOnAllStepsPassed
      && membershipDetail.steps.length > 0
      && membershipDetail.steps.every((step) => resolveStep(step) === 'Passed')
    ) {
      setMembershipResult(selectedMembership, 'pass', true)
    }
  }, [canMutate, selectedMembership, membershipDetail, currentSummary, currentLocalRun, updateExecution, stepAutoAdvance, autoPassOnAllStepsPassed, setMembershipResult])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (browserOpen) {
          setBrowserOpen(false)
          return
        }
        if (selectedMembership) closeExecution()
        return
      }
      if (!selectedMembership || !membershipDetail || !canMutate || selectedIds.size > 0) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="listbox"], [role="dialog"], .rv2-browser, .ss')) return
      const key = event.key.toLowerCase()
      if (key === 'arrowup' || key === 'arrowleft') {
        event.preventDefault()
        navigateExecution(-1)
      } else if (key === 'arrowdown' || key === 'arrowright') {
        event.preventDefault()
        navigateExecution(1)
      } else {
        const result = key === 'p' ? 'pass' : key === 'f' ? 'fail' : key === 'b' ? 'blocked' : key === 's' ? 'skip' : key === '0' ? 'not_run' : null
        if (result) {
          event.preventDefault()
          setMembershipResult(selectedMembership, result, true)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [browserOpen, selectedMembership, membershipDetail, canMutate, selectedIds.size, closeExecution, navigateExecution, setMembershipResult])

  const activeCase = selectedMembership ? getCase(selectedMembership.testCaseId) : undefined
  const activeExecution = selectedMembership
    ? currentLocalRun?.executions[selectedMembership.testCaseId]
    : undefined
  const activeHistory = selectedMembership
    ? (currentLocalRun?.executionLog ?? []).filter((entry) => entry.caseId === selectedMembership.testCaseId)
    : []
  const linkedRequirements = (activeCase?.requirementIds ?? [])
    .map((id) => activeRequirements.find((requirement) => requirement.id === id))
    .filter((requirement): requirement is NonNullable<typeof requirement> => !!requirement)
  const customFields = adminSettings.customFields
    .filter((field) => activeProject.activeCustomFieldIds.includes(field.id))
    .map((field) => {
      const raw = activeCase?.customFieldValues?.[field.id]
      return {
        id: field.id,
        name: field.name,
        value: Array.isArray(raw) ? raw.join(', ') : raw == null ? '—' : String(raw),
      }
    })
  const selectedPageIndex = selectedMembership
    ? page.memberships.findIndex((membership) => membership.testRunCaseId === selectedMembership.testRunCaseId)
    : -1
  const selectedGlobalPosition = selectedPageIndex >= 0 ? offset + selectedPageIndex + 1 : 0
  const failedBlocked = currentSummary
    ? currentSummary.caseCounts.failed + currentSummary.caseCounts.blocked
    : 0
  const exportContext: ExportDrawerContext | null = currentLocalRun ? {
    entry: 'run',
    run: currentLocalRun,
    wholeLabel: currentLocalRun.name,
    wholeCount: currentSummary?.caseCounts.total ?? currentLocalRun.caseOrder.length,
    wholeCountUnit: 'cases',
    filterLabel: 'Current filtered page',
    filteredCaseIds: page.memberships.map((membership) => membership.testCaseId),
    selectedCaseIds: [...selectedIds],
    fileStem: `run-${currentLocalRun.runKey}`,
    initialFormat: exportFormat,
  } : null

  const runsFreshTopbar = (
    <FreshTopbar
      breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'testruns', 'Test runs', currentSummary?.runRef)}
      searchPlaceholder="Search runs…"
      searchWidth={200}
    />
  )

  if (activeProjectDataLoading && summaryPage.length === 0) {
    return (
      <div className="view">
        {runsFreshTopbar}
        <ScreenLoading label="Loading test runs…" lines={7} />
      </div>
    )
  }

  return (
    <div className="view">
      {runsFreshTopbar}
      <div className={`runs-v2${execMaximized ? ' dp-maximized' : ''}`}>
        <div className="rv2-main">
          <header className="rv2-top">
            <RunTitleSwitcher
              run={currentSummary}
              open={browserOpen}
              restoreFocus={browserWasOpened}
              onToggle={() => {
                setBrowserWasOpened(true)
                setBrowserOpen((value) => !value)
              }}
            />
            <div className="rv2-run-actions">
              <button
                type="button"
                className={`btn btn-sm${runRecycleOpen ? ' on' : ''}`}
                onClick={() => setRunRecycleOpen((open) => !open)}
              >
                <i className="ti ti-trash" style={{ fontSize: 12 }} aria-hidden /> Recycle Bin
              </button>
              <TestRunsTopbar
                currentRun={currentLocalRun}
                canEdit={canEditRuns}
                canDelete={canDeleteRuns}
                canCreate={canCreateRuns}
                canReopen={canReopenRuns}
                reopenBlockedTitle={policyTitles.reopen}
                hideCreate={runRecycleOpen}
                isArchived={currentSummary?.status === 'archived' && !currentSummary.recycledAt}
                statusPending={statusSavingRunId !== null && statusSavingRunId === currentSummary?.id}
                onSealToggle={() => {
                  if (currentSummary?.status === 'sealed') {
                    // BUG-134: the pill reads currentSummary, so patch it as Unarchive does.
                    const previous = currentSummary
                    setCurrentSummary({ ...currentSummary, status: 'active' })
                    settleRunStatus(unsealRun(), previous)
                  } else setCloseConfirmOpen(true)
                }}
                onDuplicate={() => {
                  if (!currentLocalRun) return
                  void duplicateRun(currentLocalRun.id).then((result) => result && router.push(testRunPath(activeProject.key, result.runKey)))
                }}
                onDelete={() => setDeleteConfirmOpen(true)}
                onCreateRun={() => setCreateOpen(true)}
                onEdit={() => setEditOpen(true)}
                onExport={(format) => { setExportFormat(format); setExportOpen(true) }}
                onCreateRerun={() => setRerunOpen(true)}
                onArchive={() => {
                  if (!currentSummary) return
                  if (currentSummary.status === 'archived') {
                    const previous = currentSummary
                    setCurrentSummary({ ...currentSummary, status: 'sealed' })
                    settleRunStatus(unarchiveRun(currentSummary.id), previous)
                  } else {
                    setArchiveConfirmOpen(true)
                  }
                }}
              />
            </div>
          </header>
          <RunBrowserOverlay
            open={browserOpen}
            state={browserState}
            query={browserQuery}
            onQueryChange={setBrowserQuery}
            onClose={() => setBrowserOpen(false)}
            onSelect={selectRun}
            onLoadMore={loadMoreRuns}
            onCreate={runRecycleOpen || !canCreateRuns ? undefined : () => { setBrowserOpen(false); setCreateOpen(true) }}
            projectId={projectMismatch ? undefined : activeProject.id}
            kind={browserKind}
            onKindChange={(kind) => { setBrowserKind(kind); setBrowserSource('') }}
            source={browserSource}
            onSourceChange={setBrowserSource}
          />
          {summaryError && !currentSummary ? <div className="rv2-state rv2-error">{summaryError}</div> : null}
          {runRecycleOpen ? (
            <div className="rv2-table-wrap" style={{ padding: 12 }}>
              <RecycleBinView
                rows={runRecycleRows}
                kind="run"
                canRestore={canEditRuns}
                canPurge={canPurgeRuns}
                resetKey={`runs:${runRecycleOpen ? '1' : '0'}:${activeProject.id}`}
                nameColumn="Run"
                showActor={false}
                emptyCopy="Deleted runs appear here and can be restored. Purging a run ends that restore offer; the run stays archived."
                restoreEnabledTitle="Restore this run. It returns to the status it had before it was deleted."
                onAfterChange={() => {
                  void fetchRealRunSummaries(activeProject.id, { limit: 100 }).then(setSummaryPage).catch(() => undefined)
                }}
              />
            </div>
          ) : currentSummary ? (
            <>
              <RunSummarySection
                summary={currentSummary}
                loading={currentSummaryLoading}
                activeStatus={filters.quickStatus}
                assignedTo={filters.assignedTo}
                projectKey={activeProject.key}
                getDefect={getDefect}
                onFilter={(patch) => changeFilters({ ...filters, ...patch })}
                projectId={activeProject.id}
                canOpenJobs={!!me && me.roleLevel <= 1}
                onSettled={settleIngest}
              />
              <RunCaseFilters
                filters={filters}
                members={members}
                canAddCases={runWritable && canCreateRuns}
                onAddCases={runWritable && canCreateRuns ? () => setAddCasesOpen(true) : undefined}
                onChange={changeFilters}
              />
              {pageError ? <div className="rv2-state rv2-error">{pageError}</div> : null}
              {memberOptions.error ? <div className="rv2-state rv2-error">{memberOptions.error}</div> : null}
              {selectedIds.size > 0 ? (
                <div className="bulk on">
                  <span className="bulk-n">{selectedIds.size} selected</span>
                  <label>Assigned To
                    <select
                      disabled={!canMutate || memberOptions.loading}
                      defaultValue=""
                      onChange={(event) => {
                        const member = members.find((candidate) => candidate.userId === event.target.value) ?? null
                        const selectedMemberships = page.memberships.filter((membership) => selectedIds.has(membership.testCaseId))
                        void assignRunCases(
                          selectedMemberships.map((membership) => membership.testCaseId),
                          member?.displayName ?? '',
                          { userId: member?.userId ?? null },
                        ).then(() => {
                          setSelectedIds(new Set())
                          reconcileMemberships()
                        })
                        event.target.value = ''
                      }}
                    >
                      <option value="">Choose member…</option>
                      <option value="__unassigned__">Unassigned</option>
                      {members.map((member) => <option key={member.userId} value={member.userId}>{member.displayName}</option>)}
                    </select>
                  </label>
                  <button type="button" className="btn btn-sm" onClick={() => setSelectedIds(new Set())}>Clear</button>
                </div>
              ) : null}
              <RunCaseTable
                memberships={page.memberships}
                folders={activeFolders}
                folderCounts={page.folderCounts}
                unfiledCount={page.unfiledCount}
                total={page.total}
                offset={offset}
                pageSize={pageSize}
                loading={pageLoading}
                selectedIds={selectedIds}
                selectedCaseKey={selectedCaseKey}
                collapsedFolders={collapsedFolders}
                members={members}
                canMutate={canMutate}
                canEditRecorded={canEditRecordedResults}
                recordedBlockedTitle={policyTitles.recorded}
                customFields={projectCustomFields}
                customFieldValues={pageFieldValues}
                visibleCustomFieldIds={visibleCustomFieldIds}
                onToggleCustomColumn={(fieldId) => {
                  const current = prefs.runTableColumnsByProject[activeProject.id] ?? {}
                  updatePrefs({
                    runTableColumnsByProject: {
                      ...prefs.runTableColumnsByProject,
                      [activeProject.id]: { ...current, [fieldId]: current[fieldId] !== true },
                    },
                  })
                }}
                onToggleFolder={(id) => setCollapsedFolders((previous) => {
                  const next = new Set(previous)
                  if (next.has(id)) next.delete(id)
                  else next.add(id)
                  return next
                })}
                onToggleCase={(id) => setSelectedIds((previous) => {
                  const next = new Set(previous)
                  if (next.has(id)) next.delete(id)
                  else next.add(id)
                  return next
                })}
                onTogglePage={(checked) => setSelectedIds(checked ? new Set(page.memberships.map((item) => item.testCaseId)) : new Set())}
                onSelect={selectMembership}
                projectKey={activeProject.key}
                onResultChange={(membership, result) => setMembershipResult(membership, result, false)}
                onAssigneeChange={(membership, member) => void setMembershipAssignee(membership, member)}
                onPageChange={setOffset}
                onPageSizeChange={setPageSize}
              />
              {selectedCaseKey ? <span className="rv2-selection-status">Selected {selectedCaseKey}</span> : null}
            </>
          ) : !summaryPageLoading && !summaryError ? (
            <div className="empty-state on">
              <div className="empty-card">
                <i className="ti ti-player-play" />
                <div className="empty-title">No runs in this project</div>
                <div className="empty-copy">Create a test run to start executing cases in this project.</div>
                {canCreateRuns ? (
                  <button
                    type="button"
                    className="btn btn-p"
                    style={{ marginTop: 12 }}
                    onClick={() => setCreateOpen(true)}
                  >
                    <i className="ti ti-plus" style={{ fontSize: 12 }} /> Create test run
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        {selectedMembership ? (
          <>
            <div className="resizer-v detail-resizer" data-resize="case-detail" data-min="540" data-max="720" />
            <div className={`dp open${execMaximized ? ' maximized' : ''}`}>
              {detailLoading && !membershipDetail ? (
                <div className="rv2-execution">
                  <header className="dp-hd">
                    <div className="rv2-exec-title">
                      <span className="rv2-case-id-link">{selectedMembership.caseRef}</span>
                      <span className="dp-ttl">{selectedMembership.title}</span>
                    </div>
                    <button type="button" className="dp-max-btn" onClick={closeExecution} aria-label="Close detail panel">
                      <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
                    </button>
                  </header>
                  <div className="rv2-state">Loading execution…</div>
                </div>
              ) : null}
              {detailError && !membershipDetail ? (
                <div className="rv2-execution">
                  <header className="dp-hd">
                    <div className="rv2-exec-title">
                      <span className="rv2-case-id-link">{selectedMembership.caseRef}</span>
                      <span className="dp-ttl">{selectedMembership.title}</span>
                    </div>
                    <button type="button" className="dp-max-btn" onClick={closeExecution} aria-label="Close detail panel">
                      <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
                    </button>
                  </header>
                  <div className="rv2-state rv2-error">
                    <p>{detailError}</p>
                    <button type="button" className="btn btn-sm" onClick={() => openMembership(selectedMembership)}>Retry</button>
                  </div>
                </div>
              ) : null}
              {membershipDetail && currentSummary ? (
                <ExecutionSidePanel
                  projectId={activeProject.id}
                  projectKey={activeProject.key}
                  runId={currentSummary.id}
                  runRef={currentSummary.runRef}
                  detail={membershipDetail}
                  liveCase={activeCase}
                  execution={activeExecution}
                  history={activeHistory}
                  requirements={linkedRequirements}
                  customFields={customFields}
                  members={members}
                  canMutate={canMutate}
                  canEditRecorded={canEditRecordedResults}
                  recordedBlockedTitle={policyTitles.recorded}
                  notesDraftRef={executionNotesDraftRef}
                  position={selectedGlobalPosition}
                  total={page.total}
                  canPrevious={selectedGlobalPosition > 1}
                  canNext={selectedGlobalPosition > 0 && selectedGlobalPosition < page.total}
                  maximized={execMaximized}
                  currentActorId={sessionUserId}
                  canDeleteAnyResultComment={canEditRuns}
                  runWritable={runWritable}
                  getDefect={getDefect}
                  onToggleMaximize={() => setExecMaximized((value) => !value)}
                  autoAdvance={autoAdvance}
                  onAutoAdvanceChange={setAutoAdvance}
                  stepAutoAdvance={stepAutoAdvance}
                  onStepAutoAdvanceChange={setStepAutoAdvance}
                  autoPassOnAllStepsPassed={autoPassOnAllStepsPassed}
                  onAutoPassOnAllStepsPassedChange={setAutoPassOnAllStepsPassed}
                  expandedStepId={expandedStepId}
                  onExpandedStepChange={setExpandedStepId}
                  onClose={closeExecution}
                  onNavigate={navigateExecution}
                  onOverallResult={(result) => setMembershipResult(selectedMembership, ({
                    'Not run': 'not_run',
                    Passed: 'pass',
                    Failed: 'fail',
                    Blocked: 'blocked',
                    Skipped: 'skip',
                  } as const)[result], true)}
                  onStepResult={setStepResult}
                  onAssign={(member) => void setMembershipAssignee(selectedMembership, member)}
                  onAddGeneralComment={(body) => addGeneralComment(selectedMembership.testCaseId, body)}
                  onAddStepComment={(stepId, body) => addStepComment(selectedMembership.testCaseId, stepId, body)}
                  onSaveNotes={(notes) => {
                    if (!currentSummary) return
                    updateExecution(
                      selectedMembership.testCaseId,
                      { resultNotes: notes },
                      { runId: currentSummary.id, testRunCaseId: selectedMembership.testRunCaseId },
                    )
                  }}
                  onJiraDefectLinked={(defectId, defect) => {
                    if (defect) ingestDefect(defect)
                    registerDefectOnExecution(currentSummary.id, selectedMembership.testCaseId, defectId)
                    const projectId = activeProject.id
                    const runId = currentSummary.id
                    const testRunCaseId = selectedMembership.testRunCaseId
                    void fetchRealRunSummary(runId, projectId).then((next) => {
                      if (activeProjectIdRef.current === projectId) setCurrentSummary((current) => (current?.id === runId ? next : current))
                    }).catch(() => undefined)
                    void fetchRealRunMembershipDetail(runId, testRunCaseId, projectId).then((next) => {
                      if (activeProjectIdRef.current === projectId) {
                        registerRunMembershipDetail(runId, next)
                        setMembershipDetail((current) => (current?.testRunCaseId === testRunCaseId ? next : current))
                      }
                    }).catch(() => undefined)
                  }}
                  onJiraDefectUnlinked={() => {
                    const projectId = activeProject.id
                    const runId = currentSummary.id
                    const testRunCaseId = selectedMembership.testRunCaseId
                    void fetchRealRunSummary(runId, projectId).then((next) => {
                      if (activeProjectIdRef.current === projectId) setCurrentSummary((current) => (current?.id === runId ? next : current))
                    }).catch(() => undefined)
                    void fetchRealRunMembershipDetail(runId, testRunCaseId, projectId).then((next) => {
                      if (activeProjectIdRef.current === projectId) {
                        registerRunMembershipDetail(runId, next)
                        setMembershipDetail((current) => (current?.testRunCaseId === testRunCaseId ? next : current))
                      }
                    }).catch(() => undefined)
                  }}
                />
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      <CreateRunModal open={createOpen} onClose={() => setCreateOpen(false)} />
      <EditRunModal open={editOpen} run={currentLocalRun} onClose={() => setEditOpen(false)} />
      <AddCasesToRunModal
        open={addCasesOpen}
        runId={currentSummary?.id}
        projectId={activeProject.id}
        onClose={() => setAddCasesOpen(false)}
        onAdded={() => {
          if (!currentSummary) return
          const runId = currentSummary.id
          const projectId = activeProject.id
          // Newly added cases should be visible immediately; jump back to the
          // first page rather than leaving the user on a mid-run page where
          // the new rows typically will not appear.
          setOffset(0)
          void fetchRealRunSummary(runId, projectId).then((next) => {
            if (activeProjectIdRef.current === projectId) setCurrentSummary((current) => (current?.id === runId ? next : current))
          }).catch(() => undefined)
          // Reuse the existing memberships refetch token rather than adding a
          // second one — same effect the execution panel uses after mutations.
          setReconcileKey((value) => value + 1)
        }}
      />
      <CreateRerunModal open={rerunOpen} sourceRunId={currentSummary?.id} projectId={activeProject.id} onClose={() => setRerunOpen(false)} />
      <ExportDrawer open={exportOpen} onClose={() => setExportOpen(false)} context={exportContext} />
      <ConfirmDialog
        open={closeConfirmOpen}
        title={currentSummary ? `Close test run ${currentSummary.runRef}?` : 'Close test run?'}
        message={
          currentSummary
            ? `${failedBlocked} failed and blocked case${failedBlocked === 1 ? '' : 's'} will remain in this result set. Closing seals the run — results become read-only.`
            : ''
        }
        confirmLabel="Close test run"
        severity="warning"
        icon="ti-lock"
        onConfirm={() => {
          // BUG-134: the pill reads currentSummary, so patch it as Archive does.
          if (currentSummary) {
            const previous = currentSummary
            setCurrentSummary({ ...currentSummary, status: 'sealed' })
            settleRunStatus(sealRun(), previous)
          } else {
            void sealRun()
          }
          setCloseConfirmOpen(false)
        }}
        onCancel={() => setCloseConfirmOpen(false)}
      />
      <ConfirmDialog
        open={archiveConfirmOpen}
        title="Archive test run"
        message={
          currentLocalRun
            ? `Archive "${currentLocalRun.name}"? It is hidden from the run list and kept permanently. You can unarchive it later from Archived.`
            : ''
        }
        confirmLabel="Archive"
        severity="warning"
        icon="ti-archive"
        onConfirm={() => {
          if (currentSummary) {
            const previous = currentSummary
            setCurrentSummary({ ...currentSummary, status: 'archived' })
            settleRunStatus(archiveRun(currentSummary.id), previous)
          }
          setArchiveConfirmOpen(false)
        }}
        onCancel={() => setArchiveConfirmOpen(false)}
      />
      <ConfirmDialog
        open={deleteConfirmOpen}
        title="Delete test run?"
        message={
          currentLocalRun
            ? `Delete "${currentLocalRun.name}"? It will move to the Recycle Bin, where it can be restored.`
            : ''
        }
        confirmLabel="Delete"
        severity="danger"
        onConfirm={() => {
          if (currentLocalRun) {
            deleteRun(currentLocalRun.id)
            router.push(testRunPath(activeProject.key))
          }
          setDeleteConfirmOpen(false)
        }}
        onCancel={() => setDeleteConfirmOpen(false)}
      />
    </div>
  )
}
