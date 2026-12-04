'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { FreshTopbar } from '../components/FreshTopbar'
import { ScreenLoading } from '../components/ScreenLoading'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { ExportDrawer, reportErrorMessage, type ExportDrawerContext } from '../components/ExportDrawer'
import { useFresh } from '../data/FreshProvider'
import { roleBlockedTitle, useRealProjectRole } from '../hooks/useRealProjectRole'
import type { ExecStatus, SavedReport } from '../data/demo-model'
import { EXEC_TO_LEGACY, folderLabel, LEGACY_TO_EXEC } from '../data/demo-model'
import {
  artifactKindLabel,
  downloadExport,
  formatBytes,
  getExportBlob,
  getExportContent,
  printReport,
  regenerateExport,
  registerExportBlob,
} from '../data/export-utils'
import { fetchRealExportContent, generateRealExport } from '@/lib/testlane/export-client'
import { viewerTimeZone } from '../data/report-options'
import { RANGE_OPTIONS, SAVED_REPORT_DESCRIPTION_MAX } from '../data/saved-report-options'
import { SavedReportDialog, type SavedReportDialogValues } from '../components/SavedReportDialog'
import {
  computeDrillDownRows,
  computeEffectiveness,
  computeReportKpis,
  computeScopedRunStats,
  computeTopFailingCases,
  resolveRequirementCoverage,
  resolveScopedRuns,
  type DrillDownFilter,
  type EffectivenessMetrics,
  type ReportKpis,
  type RequirementCoverage,
  type RequirementCoverageStatus,
  type ScopedRunStat,
} from '../data/report-utils'
import { DRILL_DOWN_PAGE, useReportDrillDown, useReportSummary } from '../hooks/useReportSummary'
import type { RealReportResultStatus, RealReportSummary, RealReportSummaryRun } from '@/lib/testlane/report-summary-client'
import { RequirementCoverageBadge } from '../components/RequirementCoverageBadge'
import { RunDonut } from '../components/RunDonut'
import { runGroupLabelFromFlags, runStatusPill } from '../components/runs-v2/types'
import {
  createRealReportShare,
  emailRealReportShare,
  fetchRealReportShares,
  revokeRealReportShare,
  type RealReportShare,
} from '@/lib/testlane/report-share-client'
import { DEMO_PROJECT_ID, TestlaneApiError } from '@/lib/testlane/project-client'
import { isRealId } from '@/lib/testlane/case-client'
import { JiraLinkCreatePanel } from '../components/jira/JiraLinkCreatePanel'
import { JIRA_LINK_CREATE_GUARD_ID } from '../components/jira/jira-create-draft'
import { useConfirmUnsaved } from '@/fresh/components/UnsavedChangesGuard'
import { MilestoneReportDialog } from '../components/milestone-report/MilestoneReportDialog'
import { GeneratedReportsPanel } from '../components/milestone-report/GeneratedReportsPanel'

/** WI-213: Save as report and Create similar when the role lacks reports.create (BUG-507's "Your role can't …" form). */
const SAVE_REPORT_BLOCKED_TITLE = "Your role can't save reports."

/** BUG-316: the drill-down's Link defect title when the role lacks defects.create (BUG-507's "Your role can't …" form). */
const LINK_DEFECT_BLOCKED_TITLE = "Your role can't create or link defects."

// WI-123: chart colours are tokens (fresh.css), so each theme gets its own; light values are unchanged.
const FOLDER_PALETTE = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)', 'var(--chart-7)', 'var(--chart-8)']

const STATUS_COLOR: Record<ExecStatus, string> = {
  Passed: 'var(--chart-pass)',
  Failed: 'var(--chart-fail)',
  Blocked: 'var(--chart-block)',
  Skipped: 'var(--chart-skip)',
  'Not run': 'var(--chart-notrun)',
}

interface ControlState {
  scopeType: 'project' | 'plan' | 'run'
  scopeId?: string
  rangeRuns: number
  compare: boolean
}

const DEFAULT_CONTROLS: ControlState = { scopeType: 'project', rangeRuns: 6, compare: false }

/** WI-133: one row per run in scope, from the server's answer or (demo project) the browser's stats. */
interface ReportRunView {
  id: string
  runKey: string
  name: string
  planName: string | null
  status: 'active' | 'sealed' | 'archived'
  statusLabel: string
  passed: number
  failed: number
  blocked: number
  notRun: number
  passRate: number | null
  progressPct: number
  failuresByRootFolder: Record<string, number>
}

interface FailingCaseView {
  caseId: string
  caseKey: string
  title: string
  failCount: number
  lastStatuses: ExecStatus[]
  defects: Array<{ id: string; label: string }>
}

type RequirementCoverageView = RequirementCoverage & { requirementKey: string; title: string }

interface DrillRowView {
  runId: string
  runKey: string
  runSealed: boolean
  caseId: string
  caseKey: string
  caseTitle: string
  status: ExecStatus
  testedBy?: string
  defects: Array<{ id: string; label: string }>
}

const EMPTY_KPIS: ReportKpis = {
  passRate: null,
  runCoveragePct: 0,
  coveredCaseCount: 0,
  totalCaseCount: 0,
  openFailures: 0,
  blocked: 0,
  avgCasesPerDay: null,
  executedCount: 0,
  passedCount: 0,
}

const EMPTY_EFFECTIVENESS: EffectivenessMetrics = {
  defectsPer100Executions: null,
  flakyCaseRate: null,
  flakyCaseCount: 0,
  casesWithMultipleExecutions: 0,
  avgHoursToFirstResult: null,
  runsWithLogData: 0,
}

const COVERAGE_LABEL: Record<RealReportSummary['requirementCoverage'][number]['status'], RequirementCoverageStatus> = {
  uncovered: 'Uncovered',
  not_run: 'Covered — not run',
  passing: 'Covered — passing',
  has_failures: 'Covered — has failures',
}

function serverRunView(r: RealReportSummaryRun): ReportRunView {
  return {
    id: r.id,
    runKey: r.runKey,
    name: r.name,
    planName: r.planName,
    status: r.status,
    statusLabel: runGroupLabelFromFlags({ sealed: r.status === 'sealed', archivedAt: r.status === 'archived' ? r.createdAt : null }),
    passed: r.passed,
    failed: r.failed,
    blocked: r.blocked,
    notRun: r.notRun,
    passRate: r.passRate,
    progressPct: r.progressPct,
    failuresByRootFolder: r.failuresByRootFolder,
  }
}

function localRunView(s: ScopedRunStat): ReportRunView {
  return {
    id: s.run.id,
    runKey: s.run.runKey,
    name: s.run.name,
    planName: s.run.planName ?? null,
    status: s.run.archivedAt ? 'archived' : s.run.sealed ? 'sealed' : 'active',
    statusLabel: runGroupLabelFromFlags(s.run),
    passed: s.summary.passed,
    failed: s.summary.failed,
    blocked: s.summary.blocked,
    notRun: s.summary.notRun,
    passRate: s.passRate,
    progressPct: s.progressPct,
    failuresByRootFolder: s.failuresByRootFolder,
  }
}

/** WI-133: why the server's answer is missing, in words; a deleted plan or run gets its own message. */
function reportLoadFailure(err: unknown): { title: string; detail: string; gone: boolean } {
  const code = err instanceof TestlaneApiError ? err.code : ''
  if (code === 'RUN_NOT_FOUND') {
    return { title: "This report's run no longer exists.", detail: 'It was deleted from the project. Choose another scope above, or open the overview.', gone: true }
  }
  if (code === 'PLAN_NOT_FOUND') {
    return { title: "This report's test plan no longer exists.", detail: 'It was deleted from the project. Choose another scope above, or open the overview.', gone: true }
  }
  return {
    title: "Couldn't load this report from the server.",
    detail: err instanceof TestlaneApiError && err.message ? err.message : 'Check your connection and try again.',
    gone: false,
  }
}

export function ReportsScreen() {
  const {
    activeProject,
    activeCases,
    activeFolders,
    activePlans,
    state,
    activeSavedReports,
    saveReport,
    renameSavedReport,
    setSavedReportShared,
    editSavedReport,
    deleteSavedReport,
    getDefect,
    activeExports,
    recordExport,
    deleteExport,
    activeRequirements,
    getRequirement,
    activeProjectDataLoading,
    notifyError,
  } = useFresh()

  const [railView, setRailView] = useState<'report' | 'exports' | 'generated'>('report')
  const [deleteReport, setDeleteReport] = useState<SavedReport | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [controls, setControls] = useState<ControlState>(DEFAULT_CONTROLS)
  // PRJA-4345: Milestone report… (Project Administrator and up, real projects) and its `?milestoneReport=` entry.
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const milestoneReportParam = searchParams?.get('milestoneReport') ?? null
  const reportRole = useRealProjectRole(activeProject.id)
  // The seeded Demo Project is a real server project; it is excluded as ProjectSwitcher.tsx recognises it.
  const isDemoProject = activeProject.id === DEMO_PROJECT_ID || activeProject.key === 'DP'
  const canMilestoneReport =
    isRealId(activeProject.id) && !isDemoProject && reportRole.loaded && reportRole.level !== null && reportRole.level <= 2
  const [milestoneReportOpen, setMilestoneReportOpen] = useState(false)
  const [milestoneReportInitial, setMilestoneReportInitial] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!milestoneReportParam || !canMilestoneReport) return
    setMilestoneReportInitial(milestoneReportParam === 'new' ? undefined : milestoneReportParam)
    setMilestoneReportOpen(true)
  }, [milestoneReportParam, canMilestoneReport])
  // `?view=generated` (the bell's failed milestone report) opens Reports › Generated, also when already on Reports.
  const viewParam = searchParams?.get('view') ?? null
  useEffect(() => {
    if (viewParam === 'generated' && canMilestoneReport) setRailView('generated')
  }, [viewParam, canMilestoneReport])
  function closeMilestoneReport() {
    setMilestoneReportOpen(false)
    setMilestoneReportInitial(undefined)
    if (milestoneReportParam) {
      const params = new URLSearchParams(searchParams?.toString() ?? '')
      params.delete('milestoneReport')
      const qs = params.toString()
      router.replace(`${pathname ?? ''}${qs ? `?${qs}` : ''}`, { scroll: false })
    }
  }

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (new URLSearchParams(window.location.search).get('view') === 'exports') {
      setRailView('exports')
    }
  }, [])
  const [activeReportId, setActiveReportId] = useState<string | null>(null)
  const [drill, setDrill] = useState<DrillDownFilter | null>(null)
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveName, setSaveName] = useState('')
  // WI-212: an optional description saved with the report.
  const [saveDescription, setSaveDescription] = useState('')
  // WI-212: the Edit report dialog (WI-213 opens it in copy mode for Create similar). `initial` is fixed while open.
  const [reportDialog, setReportDialog] = useState<{
    mode: 'edit' | 'copy'
    reportId: string
    initial: SavedReportDialogValues
    unavailableScopeLabel: string
  } | null>(null)
  // N-WI-9: real projects keep saved reports on the server; the switch shares one with the project.
  const [saveShared, setSaveShared] = useState(false)
  const [saveBusy, setSaveBusy] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [shareOpen, setShareOpen] = useState(false)
  const [shareBusy, setShareBusy] = useState(false)
  const [shareError, setShareError] = useState<string | null>(null)
  const [shareUrl, setShareUrl] = useState<string | null>(null)
  const [shareExpiresAt, setShareExpiresAt] = useState<string | null>(null)
  const [shareEmailTo, setShareEmailTo] = useState('')
  const [shareEmailSentTo, setShareEmailSentTo] = useState<string | null>(null)
  const [shareLinks, setShareLinks] = useState<RealReportShare[]>([])
  const [shareLinksLoading, setShareLinksLoading] = useState(false)
  const [revokingShareId, setRevokingShareId] = useState<string | null>(null)

  useEffect(() => {
    if (!shareOpen) return
    if (!isRealId(activeProject.id)) {
      setShareLinks([])
      return
    }
    let cancelled = false
    setShareLinksLoading(true)
    void fetchRealReportShares(activeProject.id)
      .then((shares) => {
        if (!cancelled) setShareLinks(shares)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setShareError(err instanceof TestlaneApiError ? err.message : 'Failed to load share links.')
        }
      })
      .finally(() => {
        if (!cancelled) setShareLinksLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [shareOpen, activeProject.id])

  // All non-archived runs for the active project (independent of the run picker).
  const projectRuns = useMemo(
    () => state.runs.filter((r) => r.projectId === activeProject.id && !r.archivedAt),
    [state.runs, activeProject.id],
  )

  // WI-212: the saved-report dialog lists the same scopes as the control bar.
  const dialogPlanOptions = useMemo(
    () => activePlans.map((p) => ({ id: p.id, label: `${p.planKey} — ${p.title}` })),
    [activePlans],
  )
  const dialogRunOptions = useMemo(
    () =>
      [...projectRuns]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((r) => ({ id: r.id, label: `${r.runKey} — ${r.name}` })),
    [projectRuns],
  )
  const activeReport = activeReportId ? activeSavedReports.find((r) => r.id === activeReportId) : undefined

  // WI-133: a real project's numbers come from the server (every run and case); the demo project counts in the
  // browser as before (report-utils.ts).
  const isReal = isRealId(activeProject.id)
  // WI-213: Save as report and Create similar need reports.create; the demo project saves locally, so it may.
  const projectRole = useRealProjectRole(isReal ? activeProject.id : undefined)
  const canCreateReports = !isReal || projectRole.canCreateReports
  const createReportsBlockedTitle = canCreateReports
    ? undefined
    : roleBlockedTitle({ loaded: projectRole.loaded, failed: projectRole.failed }, SAVE_REPORT_BLOCKED_TITLE)
  const summaryScope = useMemo(
    () => ({
      scopeType: controls.scopeType,
      scopeId: controls.scopeType === 'project' ? undefined : controls.scopeId,
      rangeRuns: controls.rangeRuns,
    }),
    [controls.scopeType, controls.scopeId, controls.rangeRuns],
  )
  const summary = useReportSummary(isReal ? activeProject.id : null, summaryScope, activeReportId)
  const serverDrillFilter = useMemo(
    () =>
      isReal && drill
        ? {
            runId: drill.runId,
            rootFolderId: drill.rootFolderId,
            statuses: (drill.statuses ?? [])
              .map((st) => EXEC_TO_LEGACY[st])
              .filter((st): st is RealReportResultStatus => st !== 'not_run'),
          }
        : null,
    [isReal, drill],
  )
  const serverDrill = useReportDrillDown(isReal ? activeProject.id : null, summaryScope, serverDrillFilter)

  const scopedRuns = useMemo(
    () => (isReal ? [] : resolveScopedRuns(projectRuns, controls.scopeType, controls.scopeId, controls.rangeRuns)),
    [isReal, projectRuns, controls],
  )
  const stats = useMemo(
    () => computeScopedRunStats(scopedRuns, activeCases, activeFolders),
    [scopedRuns, activeCases, activeFolders],
  )
  const localKpis = useMemo(() => computeReportKpis(stats, activeCases), [stats, activeCases])
  const localTopFailing = useMemo(() => computeTopFailingCases(stats, activeCases), [stats, activeCases])
  const localDrillRows = useMemo(
    () => (!isReal && drill ? computeDrillDownRows(stats, activeCases, activeFolders, drill) : []),
    [isReal, drill, stats, activeCases, activeFolders],
  )
  // Area J: effectiveness metrics over the scoped runs
  const localEffectiveness = useMemo(() => computeEffectiveness(stats), [stats])
  // Area H: requirement coverage rollup (project-wide, derived)
  const localRequirementCoverage = useMemo(
    () => (isReal ? [] : resolveRequirementCoverage(state, activeProject.id)),
    [isReal, state, activeProject.id],
  )

  // One shape for both paths, so the panels don't care where the numbers came from.
  const data = summary.data
  const runViews = useMemo<ReportRunView[]>(
    () => (isReal ? (data?.runs ?? []).map(serverRunView) : stats.map(localRunView)),
    [isReal, data, stats],
  )
  const kpis: ReportKpis = isReal ? (data?.kpis ?? EMPTY_KPIS) : localKpis
  const topFailing = useMemo<FailingCaseView[]>(
    () =>
      isReal
        ? (data?.topFailing ?? []).map((f) => ({
            caseId: f.caseId,
            caseKey: f.caseKey,
            title: f.title,
            failCount: f.failCount,
            lastStatuses: f.lastStatuses.map((st) => LEGACY_TO_EXEC[st]),
            defects: f.defects,
          }))
        : localTopFailing.map((f) => ({
            caseId: f.caseId,
            caseKey: f.caseKey,
            title: f.title,
            failCount: f.failCount,
            lastStatuses: f.lastStatuses,
            defects: f.defectIds.map((id) => ({ id, label: getDefect(id)?.defectKey ?? id })),
          })),
    [isReal, data, localTopFailing, getDefect],
  )
  const effectiveness: EffectivenessMetrics = isReal ? (data?.effectiveness ?? EMPTY_EFFECTIVENESS) : localEffectiveness
  const requirementCoverage = useMemo<RequirementCoverageView[]>(
    () =>
      isReal
        ? (data?.requirementCoverage ?? []).map((cov) => ({
            requirementId: cov.requirementId,
            requirementKey: cov.requirementKey,
            title: cov.title,
            linkedCaseCount: cov.linkedCaseCount,
            passed: cov.passed,
            failed: cov.failed,
            blocked: cov.blocked,
            notRun: cov.notRun,
            status: COVERAGE_LABEL[cov.status],
          }))
        : localRequirementCoverage.flatMap((cov) => {
            const req = getRequirement(cov.requirementId)
            return req ? [{ ...cov, requirementKey: req.requirementKey, title: req.title }] : []
          }),
    [isReal, data, localRequirementCoverage, getRequirement],
  )
  const coverageSummary = useMemo(() => {
    const counts = { uncovered: 0, notRun: 0, passing: 0, failing: 0 }
    for (const cov of requirementCoverage) {
      if (cov.status === 'Uncovered') counts.uncovered += 1
      else if (cov.status === 'Covered — not run') counts.notRun += 1
      else if (cov.status === 'Covered — passing') counts.passing += 1
      else counts.failing += 1
    }
    return counts
  }, [requirementCoverage])
  // Module names: the answer names every top-level folder it counts (the browser may not have them all loaded).
  const rootFolderNames = useMemo(() => new Map((data?.rootFolders ?? []).map((f) => [f.id, f.name])), [data])
  const moduleName = (id: string) =>
    id === '__unfiled__' ? 'No folder' : (rootFolderNames.get(id) ?? folderLabel(activeFolders, id))

  const drillRows = useMemo<DrillRowView[]>(
    () =>
      isReal
        ? serverDrill.rows.map((row) => ({
            runId: row.runId,
            runKey: row.runKey,
            runSealed: row.runSealed,
            caseId: row.caseId,
            caseKey: row.caseKey,
            caseTitle: row.caseTitle,
            status: LEGACY_TO_EXEC[row.status],
            testedBy: row.testedBy ?? undefined,
            defects: row.defects,
          }))
        : localDrillRows.map((row) => ({
            runId: row.runId,
            runKey: row.runKey,
            runSealed: row.runSealed,
            caseId: row.caseId,
            caseKey: row.caseKey,
            caseTitle: row.caseTitle,
            status: row.status,
            testedBy: row.testedBy,
            defects: row.defectIds.map((id) => ({ id, label: getDefect(id)?.defectKey ?? id })),
          })),
    [isReal, serverDrill.rows, localDrillRows, getDefect],
  )
  const drillTotal = isReal ? serverDrill.total : localDrillRows.length

  // Compare deltas: last run in scope vs the one before it.
  const [prevStat, lastStat] = useMemo<[ReportRunView | null, ReportRunView | null]>(() => {
    if (runViews.length < 2) return [null, runViews[runViews.length - 1] ?? null]
    return [runViews[runViews.length - 2], runViews[runViews.length - 1]]
  }, [runViews])

  function applyControls(patch: Partial<ControlState>) {
    setControls((prev) => ({ ...prev, ...patch }))
    setActiveReportId(null)
    setDrill(null)
  }

  // The server names the scope it counted (a saved report's run may be outside the loaded runs).
  const serverScopeName = data?.scopeLabel.split(' · ')[0]
  const scopeDescription =
    isReal && serverScopeName
      ? serverScopeName
      : controls.scopeType === 'project'
        ? `whole project`
        : controls.scopeType === 'plan'
          ? `plan ${activePlans.find((p) => p.id === controls.scopeId)?.planKey ?? ''}`
          : `run ${projectRuns.find((r) => r.id === controls.scopeId)?.runKey ?? ''}`

  const exportContext: ExportDrawerContext = useMemo(
    () => ({
      entry: 'reports' as const,
      wholeLabel: `Current report — ${scopeDescription}`,
      wholeCount: runViews.length,
      wholeCountUnit: 'runs',
      fileStem: `report-${activeProject.key}`,
      // BUG-580: the export prints the runs this report counts.
      reportScope: summaryScope,
    }),
    [scopeDescription, runViews.length, activeProject.key, summaryScope],
  )

  function applySavedReport(report: SavedReport) {
    setControls({
      scopeType: report.scopeType,
      scopeId: report.scopeId,
      rangeRuns: report.rangeRuns,
      compare: report.compare,
    })
    setActiveReportId(report.id)
    setDrill(null)
  }

  async function handleSave() {
    const name = saveName.trim()
    if (!name || saveBusy || saveDescription.trim().length > SAVED_REPORT_DESCRIPTION_MAX) return
    setSaveBusy(true)
    try {
      const saved = await saveReport({
        name,
        ...(saveDescription.trim() ? { description: saveDescription.trim() } : {}),
        scopeType: controls.scopeType,
        scopeId: controls.scopeId,
        rangeRuns: controls.rangeRuns,
        compare: controls.compare,
        ...(isRealId(activeProject.id) ? { isShared: saveShared } : {}),
      })
      // On failure the error is already shown; the popover stays open with the name kept.
      if (!saved) return
      setActiveReportId(saved.reportId)
      setSaveOpen(false)
      setSaveName('')
      setSaveDescription('')
      setSaveShared(false)
    } finally {
      setSaveBusy(false)
    }
  }

  /** WI-212: what the dialog calls a saved scope the selects no longer list (archived, or deleted). */
  function unavailableScopeLabel(report: SavedReport): string {
    if (report.scopeType === 'run') {
      const run = state.runs.find((r) => r.id === report.scopeId)
      return run ? `${run.runKey} — ${run.name}` : 'Deleted run'
    }
    if (report.scopeType === 'plan') {
      const plan = activePlans.find((p) => p.id === report.scopeId)
      return plan ? `${plan.planKey} — ${plan.title}` : 'Deleted test plan'
    }
    return `Whole project — ${activeProject.name}`
  }

  function dialogValuesFrom(report: SavedReport): SavedReportDialogValues {
    return {
      name: report.name,
      description: report.description ?? '',
      scopeType: report.scopeType,
      ...(report.scopeType === 'project' ? {} : { scopeId: report.scopeId }),
      rangeRuns: report.rangeRuns,
      compare: report.compare,
      isShared: report.isShared ?? false,
    }
  }

  function openCopyDialog(report: SavedReport) {
    setReportDialog({
      mode: 'copy',
      reportId: report.id,
      // Testlane's copy convention: "<name> (copy)", cut to the 255-character limit; the copy starts Private (D4).
      initial: { ...dialogValuesFrom(report), name: `${report.name} (copy)`.slice(0, 255), isShared: false },
      unavailableScopeLabel: unavailableScopeLabel(report),
    })
  }

  /** WI-213: save the dialog's values (never the controls) as a new report through the POST, then open it. */
  async function submitCopyDialog(values: SavedReportDialogValues): Promise<string | null> {
    let failure: string | null = null
    const saved = await saveReport(
      {
        name: values.name,
        ...(values.description ? { description: values.description } : {}),
        scopeType: values.scopeType,
        ...(values.scopeType === 'project' ? {} : { scopeId: values.scopeId }),
        rangeRuns: values.rangeRuns,
        compare: values.compare,
        ...(isRealId(activeProject.id) ? { isShared: values.isShared } : {}),
      },
      { onError: (message) => { failure = message } },
    )
    if (!saved) return failure ?? "Couldn't save the report."
    setReportDialog(null)
    setActiveReportId(saved.reportId)
    setControls({
      scopeType: values.scopeType,
      scopeId: values.scopeType === 'project' ? undefined : values.scopeId,
      rangeRuns: values.rangeRuns,
      compare: values.compare,
    })
    setDrill(null)
    return null
  }

  function openEditDialog(report: SavedReport) {
    setReportDialog({
      mode: 'edit',
      reportId: report.id,
      initial: dialogValuesFrom(report),
      unavailableScopeLabel: unavailableScopeLabel(report),
    })
  }

  /** WI-212: send only what changed; a scope goes as a pair, and only when the user picked another one. */
  async function submitEditDialog(
    reportId: string,
    initial: SavedReportDialogValues,
    values: SavedReportDialogValues,
    scopeChanged: boolean,
  ): Promise<string | null> {
    const patch: Parameters<typeof editSavedReport>[1] = {}
    if (values.name !== initial.name) patch.name = values.name
    if (values.description !== initial.description) patch.description = values.description || null
    if (scopeChanged) {
      patch.scopeType = values.scopeType
      patch.scopeId = values.scopeType === 'project' ? null : (values.scopeId ?? null)
    }
    if (values.rangeRuns !== initial.rangeRuns) patch.rangeRuns = values.rangeRuns
    if (values.compare !== initial.compare) patch.compare = values.compare
    if (isRealId(activeProject.id) && values.isShared !== initial.isShared) patch.isShared = values.isShared
    if (Object.keys(patch).length === 0) {
      setReportDialog(null)
      return null
    }
    let failure: string | null = null
    const saved = await editSavedReport(reportId, patch, { onError: (message) => { failure = message } })
    if (!saved) return failure ?? "Couldn't save the report."
    setReportDialog(null)
    if (saved.isMine === false && saved.isShared === false) {
      // N-BUG-27: the report left this user's list (an admin made another user's report private).
      if (activeReportId === reportId) setActiveReportId(null)
    } else {
      // Re-apply the saved row so the open report shows its new configuration at once (not applyControls, which
      // would detach it).
      applySavedReport(saved)
    }
    return null
  }

  async function refreshShareLinks() {
    if (!isRealId(activeProject.id)) {
      setShareLinks([])
      return
    }
    setShareLinksLoading(true)
    try {
      setShareLinks(await fetchRealReportShares(activeProject.id))
    } catch (err) {
      setShareError(err instanceof TestlaneApiError ? err.message : 'Failed to load share links.')
    } finally {
      setShareLinksLoading(false)
    }
  }

  async function handleRevokeShare(shareId: string) {
    setRevokingShareId(shareId)
    setShareError(null)
    try {
      await revokeRealReportShare(activeProject.id, shareId)
      setShareLinks((current) => current.filter((share) => share.id !== shareId))
    } catch (err) {
      setShareError(err instanceof TestlaneApiError ? err.message : 'Failed to revoke share link.')
    } finally {
      setRevokingShareId(null)
    }
  }

  async function handleCreateShare() {
    setShareBusy(true)
    setShareError(null)
    setShareUrl(null)
    setShareExpiresAt(null)
    setShareEmailSentTo(null)
    const title =
      activeSavedReports.find((r) => r.id === activeReportId)?.name ??
      `Report — ${scopeDescription}`
    try {
      const share = await createRealReportShare(activeProject.id, {
        title,
        scopeType: controls.scopeType,
        scopeId: controls.scopeId,
        rangeRuns: controls.rangeRuns,
        compare: controls.compare,
      })
      const absolute = `${window.location.origin}${share.urlPath}`
      setShareUrl(absolute)
      setShareExpiresAt(share.expiresAt)
      try {
        await navigator.clipboard.writeText(absolute)
      } catch {
        // Clipboard may be unavailable; URL is still shown for manual copy.
      }
      void refreshShareLinks()
    } catch (err) {
      setShareError(err instanceof TestlaneApiError ? err.message : 'Failed to create share link.')
    } finally {
      setShareBusy(false)
    }
  }

  async function handleEmailShare() {
    const to = shareEmailTo.trim()
    if (!to) {
      setShareError('Enter a recipient email address.')
      return
    }
    setShareBusy(true)
    setShareError(null)
    setShareEmailSentTo(null)
    const title =
      activeSavedReports.find((r) => r.id === activeReportId)?.name ??
      `Report — ${scopeDescription}`
    try {
      const share = await emailRealReportShare(activeProject.id, {
        to,
        title,
        scopeType: controls.scopeType,
        scopeId: controls.scopeId,
        rangeRuns: controls.rangeRuns,
        compare: controls.compare,
      })
      const absolute = `${window.location.origin}${share.urlPath}`
      setShareUrl(absolute)
      setShareExpiresAt(share.expiresAt)
      setShareEmailSentTo(to)
      setShareEmailTo('')
    } catch (err) {
      setShareError(err instanceof TestlaneApiError ? err.message : 'Failed to email share link.')
    } finally {
      setShareBusy(false)
    }
  }

  const scopeValue =
    controls.scopeType === 'project' ? 'project' : `${controls.scopeType}:${controls.scopeId ?? ''}`

  function handleScopeChange(value: string) {
    if (value === 'project') {
      applyControls({ scopeType: 'project', scopeId: undefined })
    } else {
      const [type, id] = value.split(':')
      applyControls({ scopeType: type as 'plan' | 'run', scopeId: id })
    }
  }

  const drillChips: { label: string; onRemove: () => void }[] = []
  if (drill) {
    if (drill.runId) {
      const run = runViews.find((r) => r.id === drill.runId)
      drillChips.push({
        label: `Run: ${run ? `${run.runKey} ${run.name}` : drill.runId}`,
        onRemove: () => setDrill((d) => (d ? { ...d, runId: undefined } : d)),
      })
    }
    if (drill.rootFolderId) {
      drillChips.push({
        label: `Module: ${moduleName(drill.rootFolderId)}`,
        onRemove: () => setDrill((d) => (d ? { ...d, rootFolderId: undefined } : d)),
      })
    }
    for (const status of drill.statuses ?? []) {
      drillChips.push({
        label: `Result: ${status}`,
        onRemove: () =>
          setDrill((d) =>
            d ? { ...d, statuses: (d.statuses ?? []).filter((s) => s !== status) } : d,
          ),
      })
    }
  }

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'reports', 'Reports')}
        subtitle={activeProject.name}
        searchPlaceholder="Search everything…"
        actions={
          <>
            {canMilestoneReport ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setMilestoneReportInitial(undefined)
                  setMilestoneReportOpen(true)
                }}
                title="Generate a report for a milestone's runs"
              >
                <i className="ti ti-flag" style={{ fontSize: 12 }} /> Milestone report…
              </button>
            ) : null}
            <div style={{ position: 'relative' }}>
              <button
                type="button"
                className="btn"
                aria-disabled={!canCreateReports}
                title={createReportsBlockedTitle}
                style={!canCreateReports ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                onClick={() => {
                  if (canCreateReports) setSaveOpen((v) => !v)
                }}
              >
                <i className="ti ti-device-floppy" style={{ fontSize: 12 }} /> Save as report
              </button>
              {saveOpen ? (
                <div className="rp-save-pop">
                  <div className="rp-save-lbl">Save current view as a named report</div>
                  <input
                    className="rp-input"
                    autoFocus
                    placeholder="e.g. Sprint regression overview"
                    value={saveName}
                    onChange={(e) => setSaveName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleSave()
                      if (e.key === 'Escape') setSaveOpen(false)
                    }}
                  />
                  <textarea
                    className="rp-input rp-save-desc"
                    rows={2}
                    placeholder="Description (optional)"
                    aria-label="Description (optional)"
                    value={saveDescription}
                    onChange={(e) => setSaveDescription(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setSaveOpen(false)
                    }}
                  />
                  {saveDescription.trim().length > SAVED_REPORT_DESCRIPTION_MAX ? (
                    <div className="form-error">
                      {saveDescription.trim().length.toLocaleString()} / {SAVED_REPORT_DESCRIPTION_MAX.toLocaleString()} characters: shorten it to save
                    </div>
                  ) : null}
                  {isRealId(activeProject.id) ? (
                    <label className="rp-save-share">
                      <input
                        type="checkbox"
                        checked={saveShared}
                        onChange={(e) => setSaveShared(e.target.checked)}
                      />{' '}
                      Share with project
                    </label>
                  ) : null}
                  <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                    <button type="button" className="btn" onClick={() => setSaveOpen(false)}>Cancel</button>
                    <button
                      type="button"
                      className="btn btn-p"
                      disabled={
                        !saveName.trim() || saveBusy || saveDescription.trim().length > SAVED_REPORT_DESCRIPTION_MAX
                      }
                      onClick={() => void handleSave()}
                    >
                      {saveBusy ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
            <div style={{ position: 'relative' }}>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setShareOpen((v) => !v)
                  setShareError(null)
                  if (!shareOpen) {
                    setShareUrl(null)
                    setShareExpiresAt(null)
                    setShareEmailSentTo(null)
                  }
                }}
                title="Create a shareable link for the current report view"
              >
                <i className="ti ti-link" style={{ fontSize: 12 }} /> Share
              </button>
              {shareOpen ? (
                <div className="rp-save-pop" style={{ width: 320 }}>
                  <div className="rp-save-lbl">Shareable link (frozen snapshot, expires in 30 days)</div>
                  <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 8 }}>
                    Opens without the app shell — print-friendly, like the HTML “PDF” export.
                  </div>
                  {shareError ? (
                    <div role="alert" style={{ fontSize: 12, color: 'var(--danger, #b42318)', marginBottom: 8 }}>
                      {shareError}
                    </div>
                  ) : null}
                  {shareEmailSentTo ? (
                    <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 8 }}>
                      Email queued for {shareEmailSentTo}.
                    </div>
                  ) : null}
                  {shareUrl ? (
                    <>
                      <input className="rp-input" readOnly value={shareUrl} onFocus={(e) => e.target.select()} />
                      <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6 }}>
                        {shareExpiresAt
                          ? `Expires ${new Date(shareExpiresAt).toLocaleString()} · copied to clipboard when available`
                          : 'Copied to clipboard when available'}
                      </div>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-p"
                      disabled={shareBusy}
                      onClick={() => void handleCreateShare()}
                      style={{ width: '100%' }}
                    >
                      {shareBusy ? 'Creating…' : 'Create link'}
                    </button>
                  )}
                  <div className="rp-save-lbl" style={{ marginTop: 12 }}>
                    Email link
                  </div>
                  <input
                    className="rp-input"
                    type="email"
                    placeholder="recipient@example.com"
                    value={shareEmailTo}
                    onChange={(e) => setShareEmailTo(e.target.value)}
                    disabled={shareBusy}
                    style={{ marginBottom: 8 }}
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={shareBusy || !shareEmailTo.trim()}
                    onClick={() => void handleEmailShare()}
                    style={{ width: '100%' }}
                  >
                    {shareBusy ? 'Sending…' : 'Email share link'}
                  </button>
                  <div className="rp-save-lbl" style={{ marginTop: 12 }}>
                    Manage share links
                  </div>
                  {shareLinksLoading ? (
                    <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 8 }}>Loading links…</div>
                  ) : shareLinks.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 8 }}>No active share links for this project.</div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 8, maxHeight: 180, overflowY: 'auto' }}>
                      {shareLinks.map((share) => (
                        <div key={share.id} style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '6px 8px' }}>
                          <div style={{ fontSize: 12, fontWeight: 600 }}>
                            {share.title || share.scopeType}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text3)' }}>
                            {share.scopeType}
                            {share.scopeId ? ` · ${share.scopeId}` : ''}
                            {' · '}created {new Date(share.createdAt).toLocaleDateString()}
                            {' · '}expires {new Date(share.expiresAt).toLocaleDateString()}
                          </div>
                          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                            <button
                              type="button"
                              className="btn"
                              style={{ fontSize: 11 }}
                              onClick={() => {
                                const absolute = `${window.location.origin}${share.urlPath}`
                                void navigator.clipboard.writeText(absolute).catch(() => undefined)
                                setShareUrl(absolute)
                                setShareExpiresAt(share.expiresAt)
                              }}
                            >
                              Copy
                            </button>
                            <button
                              type="button"
                              className="btn"
                              style={{ fontSize: 11 }}
                              disabled={revokingShareId === share.id}
                              onClick={() => void handleRevokeShare(share.id)}
                            >
                              {revokingShareId === share.id ? 'Revoking…' : 'Revoke'}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', marginTop: 8 }}>
                    <button type="button" className="btn" onClick={() => setShareOpen(false)}>
                      Close
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="btn"
              onClick={() => setExportOpen(true)}
              title="Export the current report scope"
            >
              <i className="ti ti-download" style={{ fontSize: 12 }} /> Export
            </button>
          </>
        }
      />
      {activeProjectDataLoading ? (
        <ScreenLoading label="Loading reports…" />
      ) : (
      <div className="rp-wrap">
        <div className="rp-rail">
          <div className="rp-rail-lbl">Reports</div>
          <button
            type="button"
            className={`rp-rail-item${railView === 'report' && activeReportId === null ? ' on' : ''}`}
            onClick={() => {
              setControls(DEFAULT_CONTROLS)
              setActiveReportId(null)
              setDrill(null)
              setRailView('report')
            }}
          >
            <i className="ti ti-chart-bar" style={{ fontSize: 12 }} /> Overview (default)
          </button>
          <div className="rp-rail-lbl">Saved reports</div>
          {activeSavedReports.length === 0 ? (
            <div className="rp-rail-empty">No saved reports yet — set up the controls and use “Save as report”.</div>
          ) : (
            activeSavedReports.map((report) => (
              <div key={report.id} className={`rp-rail-item rp-rail-saved${activeReportId === report.id ? ' on' : ''}`}>
                {renamingId === report.id ? (
                  <input
                    className="rp-input"
                    autoFocus
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onFocus={(e) => e.target.select()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        void renameSavedReport(report.id, renameValue)
                        setRenamingId(null)
                      }
                      if (e.key === 'Escape') setRenamingId(null)
                    }}
                    onBlur={() => setRenamingId(null)}
                  />
                ) : (
                  <>
                    <button
                      type="button"
                      className="rp-rail-name"
                      title={
                        report.isMine === false
                          ? `${report.name}, by ${report.createdByName ?? 'a removed user'}`
                          : report.name
                      }
                      onClick={() => { applySavedReport(report); setRailView('report') }}
                    >
                      <i className="ti ti-report-analytics" style={{ fontSize: 12 }} /> {report.name}
                      {report.isMine === false ? (
                        <span className="rp-rail-by"> by {report.createdByName ?? 'a removed user'}</span>
                      ) : null}
                    </button>
                    {report.isShared ? (
                      <i
                        className="ti ti-users rp-rail-shared"
                        title="Shared with the project"
                        aria-label="Shared with the project"
                        style={{ fontSize: 11 }}
                      />
                    ) : null}
                    {report.canEdit !== false ? (
                      <>
                        {isRealId(report.id) ? (
                          <button
                            type="button"
                            className="rp-rail-ic"
                            title={report.isShared ? 'Make private' : 'Share with project'}
                            aria-label={report.isShared ? 'Make private' : 'Share with project'}
                            onClick={() => void setSavedReportShared(report.id, !report.isShared)}
                          >
                            <i className={`ti ${report.isShared ? 'ti-lock' : 'ti-share'}`} style={{ fontSize: 11 }} />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="rp-rail-ic"
                          title="Rename"
                          onClick={() => {
                            setRenamingId(report.id)
                            setRenameValue(report.name)
                          }}
                        >
                          <i className="ti ti-pencil" style={{ fontSize: 11 }} />
                        </button>
                        <button
                          type="button"
                          className="rp-rail-ic"
                          title="Delete"
                          onClick={() => setDeleteReport(report)}
                        >
                          <i className="ti ti-trash" style={{ fontSize: 11 }} />
                        </button>
                      </>
                    ) : null}
                  </>
                )}
              </div>
            ))
          )}
          <div className="rp-rail-lbl">Exports</div>
          <button
            type="button"
            className={`rp-rail-item${railView === 'exports' ? ' on' : ''}`}
            onClick={() => setRailView('exports')}
          >
            <i className="ti ti-file-export" style={{ fontSize: 12 }} /> Exports (this browser)
          </button>
          {canMilestoneReport ? (
            <button
              type="button"
              className={`rp-rail-item${railView === 'generated' ? ' on' : ''}`}
              onClick={() => setRailView('generated')}
            >
              <i className="ti ti-flag" style={{ fontSize: 12 }} /> Generated
            </button>
          ) : null}
        </div>

        {railView === 'generated' && canMilestoneReport ? (
          <GeneratedReportsPanel projectId={activeProject.id} />
        ) : railView === 'exports' ? (
          <div className="rp-main">
            <div className="panel" style={{ flexShrink: 0 }}>
              <div className="pnl-hd">
                <i className="ti ti-file-export" style={{ fontSize: 13, color: 'var(--accent)' }} />
                <span className="pnl-ttl">Exports (this browser)</span>
                <span className="pnl-ct">{activeExports.length}</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', marginLeft: 'auto' }}>
                  Listed in this browser only. A file stays ready until you reload the page; after that, Re-generate builds it again from current data.
                </span>
              </div>
              {activeExports.length === 0 ? (
                <div className="rp-tbl-empty">
                  No exports yet. Use the Export buttons on the Dashboard, Test Runs, Audit Trail, or this Reports page.
                </div>
              ) : (
                <div className="rp-tbl-scroll" style={{ maxHeight: 'none' }}>
                  <table className="rp-tbl">
                    <thead>
                      <tr>
                        <th>Artifact</th>
                        <th>Scope</th>
                        <th>Created</th>
                        <th>Size</th>
                        <th>Status</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {activeExports.map((e) => {
                        const ready = !!getExportBlob(e.id)
                        return (
                          <tr key={e.id}>
                            <td>
                              <div style={{ fontWeight: 600 }}>{e.fileName}</div>
                              <div style={{ fontSize: 10, color: 'var(--text3)' }}>{artifactKindLabel(e.formatChoice)}</div>
                            </td>
                            <td>{e.scopeLabel}</td>
                            <td className="rp-mono">{new Date(e.createdAt).toLocaleString()}</td>
                            <td className="rp-mono">{formatBytes(e.sizeBytes)}</td>
                            <td>
                              <span className={`pill ${ready ? 'p-pass' : 'p-notrun'}`} style={{ fontSize: 9.5, padding: '1px 6px' }}>
                                {ready ? 'Ready' : 'Expired'}
                              </span>
                            </td>
                            <td style={{ whiteSpace: 'nowrap' }}>
                              {ready && e.formatChoice === 'pdf' ? (
                                <button
                                  type="button"
                                  className="btn btn-p"
                                  style={{ fontSize: 10, padding: '2px 8px' }}
                                  title="Open the print dialog; choose Save as PDF"
                                  onClick={() => {
                                    // WI-160: a PDF report prints (Save as PDF), it isn't downloaded as .html.
                                    void getExportContent(e.id).then((content) => {
                                      if (content) void printReport(content)
                                    })
                                  }}
                                >
                                  Print
                                </button>
                              ) : ready ? (
                                <button
                                  type="button"
                                  className="btn btn-p"
                                  style={{ fontSize: 10, padding: '2px 8px' }}
                                  onClick={() => downloadExport(e.id, e.fileName)}
                                >
                                  Download
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn"
                                  style={{ fontSize: 10, padding: '2px 8px' }}
                                  title="Rebuild this artifact from current data"
                                  onClick={() => {
                                    void (async () => {
                                      if (e.regen.entry === 'audit') {
                                        // NEW-12: built on the server from the filter at the time; no spec is kept to rebuild it.
                                        notifyError('Audit Trail exports are built from the filter at the time; export again from the Audit Trail.')
                                        return
                                      }
                                      const isReport = e.formatChoice === 'pdf'
                                      try {
                                        const meta = await generateRealExport(activeProject.id, {
                                          entry: e.regen.entry,
                                          format: e.formatChoice,
                                          sections: e.sections,
                                          scopeLabel: e.scopeLabel,
                                          fileStem: e.fileName.replace(/\.(csv|html)$/i, ''),
                                          runId: e.regen.runId,
                                          caseIds: e.regen.caseIds,
                                          ...(e.regen.entry === 'plan' ? { planId: e.regen.planId, runIds: e.regen.runIds } : {}),
                                          // BUG-580: the same scope and range; an older entry has none and prints every run.
                                          ...(e.regen.entry === 'reports' && e.regen.reportScope ? { reportScope: e.regen.reportScope } : {}),
                                          // WI-160: the same report options; dates in the viewer's zone now.
                                          ...(isReport
                                            ? {
                                                ...(e.regen.reportOptions ? { reportOptions: e.regen.reportOptions } : {}),
                                                timeZone: viewerTimeZone(),
                                              }
                                            : {}),
                                        })
                                        const content = await fetchRealExportContent(activeProject.id, meta.id)
                                        const { sizeBytes } = registerExportBlob(e.id, content, meta.kind)
                                        recordExport({ ...e, createdAt: new Date().toISOString(), sizeBytes })
                                        if (isReport) void printReport(content)
                                      } catch (err) {
                                        if (isReport) {
                                          // WI-160: no browser fallback for the PDF report; the server's message
                                          // (the 5,000-case refusal, say) is shown as it is.
                                          notifyError(`Re-generate failed: ${reportErrorMessage(err)}`)
                                          return
                                        }
                                        console.warn('[testlane] Server regenerate failed — using client generator:', err)
                                        const result = regenerateExport(e, state, activeProject.name)
                                        if (!result) {
                                          notifyError('The source run for this export no longer exists — it cannot be re-generated.')
                                          return
                                        }
                                        recordExport({ ...e, createdAt: new Date().toISOString(), sizeBytes: result.sizeBytes })
                                      }
                                    })()
                                  }}
                                >
                                  Re-generate
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn"
                                style={{ fontSize: 10, padding: '2px 8px', marginLeft: 4 }}
                                title="Remove from history"
                                onClick={() => deleteExport(e.id)}
                              >
                                <i className="ti ti-trash" style={{ fontSize: 10 }} />
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        ) : (
        <div className="rp-main">
          {activeReport ? (
            // WI-212: the open saved report's name, creator (when not yours) and description.
            <div className="rp-report-hd">
              <div className="rp-report-main">
                <div className="rp-report-ttl">
                  <i className="ti ti-report-analytics" style={{ fontSize: 13, color: 'var(--accent)' }} aria-hidden />
                  <span>{activeReport.name}</span>
                  {activeReport.isMine === false ? (
                    <span className="rp-report-by">by {activeReport.createdByName ?? 'a removed user'}</span>
                  ) : null}
                </div>
                {activeReport.description ? <div className="rp-report-desc">{activeReport.description}</div> : null}
              </div>
              {/* WI-212, WI-213: the report's own actions sit on its card, not in the topbar (keeps the topbar's layout). */}
              <div className="rp-report-actions">
                {activeReport.canEdit !== false ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => openEditDialog(activeReport)}
                    title="Change this saved report's name, description, scope, range, Compare and sharing"
                  >
                    <i className="ti ti-pencil" style={{ fontSize: 12 }} /> Edit report
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn"
                  aria-disabled={!canCreateReports}
                  title={createReportsBlockedTitle ?? 'Copy this report into a new one of yours, reviewed in a dialog first'}
                  style={!canCreateReports ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                  onClick={() => {
                    if (canCreateReports) openCopyDialog(activeReport)
                  }}
                >
                  <i className="ti ti-copy" style={{ fontSize: 12 }} /> Create similar
                </button>
              </div>
            </div>
          ) : null}
          {/* Control bar */}
          <div className="rp-controls">
            <label className="rp-ctl">
              <span className="rp-ctl-lbl">Scope</span>
              <select className="rp-select" value={scopeValue} onChange={(e) => handleScopeChange(e.target.value)}>
                <option value="project">Whole project — {activeProject.name}</option>
                {activePlans.length > 0 ? (
                  <optgroup label="Test plans">
                    {activePlans.map((p) => (
                      <option key={p.id} value={`plan:${p.id}`}>{p.planKey} — {p.title}</option>
                    ))}
                  </optgroup>
                ) : null}
                {projectRuns.length > 0 ? (
                  <optgroup label="Single run">
                    {[...projectRuns].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((r) => (
                      <option key={r.id} value={`run:${r.id}`}>{r.runKey} — {r.name}</option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </label>
            <label className="rp-ctl">
              <span className="rp-ctl-lbl">Range</span>
              <select
                className="rp-select"
                value={controls.rangeRuns}
                onChange={(e) => applyControls({ rangeRuns: Number(e.target.value) })}
              >
                {RANGE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </label>
            <label className="rp-ctl rp-ctl-check">
              <input
                type="checkbox"
                checked={controls.compare}
                onChange={(e) => applyControls({ compare: e.target.checked })}
              />
              <span>Compare vs previous run</span>
            </label>
            <span className="rp-ctl-note">
              {isReal
                ? data
                  ? `${runViews.length} run${runViews.length === 1 ? '' : 's'} in scope · ${data.scopeLabel}`
                  : summary.loading
                    ? 'Counting runs in scope…'
                    : ''
                : `${runViews.length} run${runViews.length === 1 ? '' : 's'} in scope · trend buckets are runs (no sprint entity in prototype)`}
            </span>
          </div>

          {isReal && summary.loading ? (
            <ScreenLoading label="Loading report…" />
          ) : isReal && summary.error ? (
            (() => {
              const failure = reportLoadFailure(summary.error)
              return (
                <div className="panel rp-empty" role="alert">
                  <i className="ti ti-alert-triangle" style={{ fontSize: 30, color: 'var(--fail)', opacity: 0.8 }} />
                  <div style={{ fontSize: 15, fontWeight: 600 }}>{failure.title}</div>
                  <div style={{ fontSize: 12, color: 'var(--text3)', maxWidth: 420 }}>{failure.detail}</div>
                  {failure.gone ? (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setControls(DEFAULT_CONTROLS)
                        setActiveReportId(null)
                        setDrill(null)
                      }}
                    >
                      Open the overview
                    </button>
                  ) : (
                    <button type="button" className="btn btn-p" onClick={summary.retry}>
                      Retry
                    </button>
                  )}
                </div>
              )
            })()
          ) : (
          <>
            {/* KPI strip */}
            <div className="met-row" style={{ flexShrink: 0 }}>
              <KpiCard
                color="c-green"
                icon="ti-trending-up"
                value={kpis.passRate === null ? '—' : `${kpis.passRate.toFixed(1)}%`}
                label="Pass Rate"
                delta={
                  controls.compare && lastStat && prevStat && lastStat.passRate !== null && prevStat.passRate !== null
                    ? { value: lastStat.passRate - prevStat.passRate, unit: 'pp', vs: prevStat.runKey }
                    : undefined
                }
                note={kpis.passRate === null ? 'No execution data in scope' : `${kpis.passedCount} of ${kpis.executedCount} executed`}
              />
              <KpiCard
                color="c-grey"
                icon="ti-chart-donut"
                value={`${Math.round(kpis.runCoveragePct)}%`}
                label="Run Coverage"
                note={`${kpis.coveredCaseCount} of ${kpis.totalCaseCount} cases in scoped runs`}
              />
              <KpiCard
                color="c-red"
                icon="ti-alert-circle"
                value={String(kpis.openFailures)}
                label="Open Failures"
                delta={
                  controls.compare && lastStat && prevStat
                    ? { value: lastStat.failed - prevStat.failed, unit: '', vs: prevStat.runKey, invert: true }
                    : undefined
                }
                note="Failed executions in scope"
              />
              <KpiCard
                color="c-amber"
                icon="ti-ban"
                value={String(kpis.blocked)}
                label="Blocked"
                delta={
                  controls.compare && lastStat && prevStat
                    ? { value: lastStat.blocked - prevStat.blocked, unit: '', vs: prevStat.runKey, invert: true }
                    : undefined
                }
                note="Blocked executions in scope"
              />
              <KpiCard
                color="c-blue"
                icon="ti-clock-play"
                value={kpis.avgCasesPerDay === null ? '—' : kpis.avgCasesPerDay.toFixed(1)}
                label="Avg. Results / Day"
                note={kpis.avgCasesPerDay === null ? 'No execution log data' : 'From recorded execution log'}
              />
            </div>

            {runViews.length === 0 ? (
              <div className="panel rp-empty">
                <i className="ti ti-chart-bar" style={{ fontSize: 30, color: 'var(--text3)', opacity: 0.6 }} />
                <div style={{ fontSize: 15, fontWeight: 600 }}>No runs in scope</div>
                <div style={{ fontSize: 12, color: 'var(--text3)', maxWidth: 380 }}>
                  Create and execute test runs in this project (or widen the scope/range above) to see reporting data.
                </div>
              </div>
            ) : (
              <>
                {/* Charts */}
                <div className="rp-charts">
                  <div className="panel rp-chart-panel">
                    <div className="pnl-hd">
                      <i className="ti ti-chart-line" style={{ fontSize: 13, color: 'var(--accent)' }} />
                      <span className="pnl-ttl">Pass rate by run</span>
                      <span style={{ fontSize: 10, color: 'var(--text3)', marginLeft: 'auto' }}>
                        line: pass rate · dashed: execution progress · click a point to drill down
                      </span>
                    </div>
                    <PassRateLineChart stats={runViews} onPick={(runId) => setDrill({ runId, statuses: ['Failed'] })} />
                  </div>
                  <div className="panel rp-chart-panel">
                    <div className="pnl-hd">
                      <i className="ti ti-chart-bar" style={{ fontSize: 13, color: 'var(--fail)' }} />
                      <span className="pnl-ttl">Failures by module per run</span>
                      <span style={{ fontSize: 10, color: 'var(--text3)', marginLeft: 'auto' }}>
                        module = top-level folder · click a segment to drill down
                      </span>
                    </div>
                    <FailuresBarChart
                      stats={runViews}
                      folderName={moduleName}
                      onPick={(runId, rootFolderId) => setDrill({ runId, rootFolderId, statuses: ['Failed'] })}
                    />
                  </div>
                </div>

                {/* Lower row: drill-down or summary tables */}
                {drill ? (
                  <div className="panel rp-drill">
                    <div className="pnl-hd">
                      <i className="ti ti-filter" style={{ fontSize: 13, color: 'var(--accent)' }} />
                      <span className="pnl-ttl">Drill-down</span>
                      <span className="pnl-ct">{drillTotal}</span>
                      <div className="rp-chiprow">
                        {drillChips.map((chip) => (
                          <span key={chip.label} className="rp-chip">
                            {chip.label}
                            <button type="button" onClick={chip.onRemove} title="Remove filter">✕</button>
                          </span>
                        ))}
                      </div>
                      <button type="button" className="btn" style={{ marginLeft: 'auto', fontSize: 10.5, padding: '2px 8px' }} onClick={() => setDrill(null)}>
                        Back to summary
                      </button>
                    </div>
                    <DrillDownTable
                      rows={drillRows}
                      total={drillTotal}
                      loading={isReal && serverDrill.loading}
                      error={isReal ? serverDrill.error : null}
                      hasMore={isReal && serverDrill.hasMore}
                      onLoadMore={serverDrill.loadMore}
                      onDefectLinked={isReal ? serverDrill.reload : undefined}
                    />
                  </div>
                ) : (
                  <div className="rp-tables">
                    <div className="panel">
                      <div className="pnl-hd">
                        <i className="ti ti-list-details" style={{ fontSize: 13, color: 'var(--accent)' }} />
                        <span className="pnl-ttl">Run summaries</span>
                        <span className="pnl-ct">{runViews.length}</span>
                      </div>
                      <div className="rp-tbl-scroll">
                        <table className="rp-tbl">
                          <thead>
                            <tr>
                              <th>Run</th>
                              <th>Plan</th>
                              <th>P · F · B · NR</th>
                              <th>Pass %</th>
                              {controls.compare ? <th>Δ vs prev</th> : null}
                              <th>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {[...runViews].reverse().map((s, idx) => {
                              const chronological = runViews.length - 1 - idx
                              const prev = chronological > 0 ? runViews[chronological - 1] : null
                              const delta =
                                s.passRate !== null && prev && prev.passRate !== null
                                  ? s.passRate - prev.passRate
                                  : null
                              return (
                                <tr key={s.id} className="rp-tbl-row" onClick={() => setDrill({ runId: s.id, statuses: ['Failed'] })}>
                                  <td><span className="rp-runkey">{s.runKey}</span> {s.name}</td>
                                  <td>{s.planName || '—'}</td>
                                  <td className="rp-mono">
                                    <span style={{ color: 'var(--pass)' }}>{s.passed}</span> ·{' '}
                                    <span style={{ color: 'var(--fail)' }}>{s.failed}</span> ·{' '}
                                    <span style={{ color: 'var(--block)' }}>{s.blocked}</span> ·{' '}
                                    <span style={{ color: 'var(--text3)' }}>{s.notRun}</span>
                                  </td>
                                  <td className="rp-mono">{s.passRate === null ? '—' : `${s.passRate.toFixed(1)}%`}</td>
                                  {controls.compare ? (
                                    <td className={`rp-mono ${delta === null ? '' : delta >= 0 ? 'rp-up' : 'rp-dn'}`}>
                                      {delta === null ? '—' : `${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(1)} pp`}
                                    </td>
                                  ) : null}
                                  <td>
                                    <span
                                      className={`pill ${runStatusPill(s.status)}`}
                                      style={{ fontSize: 9.5, padding: '1px 6px' }}
                                    >
                                      {s.statusLabel}
                                    </span>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                    <div className="panel">
                      <div className="pnl-hd">
                        <i className="ti ti-flame" style={{ fontSize: 13, color: 'var(--fail)' }} />
                        <span className="pnl-ttl">Top failing cases</span>
                        <span className="pnl-ct">{topFailing.length}</span>
                      </div>
                      <div className="rp-tbl-scroll">
                        {topFailing.length === 0 ? (
                          <div className="rp-tbl-empty">No failed executions in scope.</div>
                        ) : (
                          <table className="rp-tbl">
                            <thead>
                              <tr>
                                <th>Case</th>
                                <th>Fails</th>
                                <th>Last 5</th>
                                <th>Defect</th>
                              </tr>
                            </thead>
                            <tbody>
                              {topFailing.map((f) => (
                                <tr key={f.caseId}>
                                  <td><span className="rp-runkey">{f.caseKey}</span> {f.title}</td>
                                  <td className="rp-mono">{f.failCount}</td>
                                  <td><StatusSparkline statuses={f.lastStatuses} /></td>
                                  <td>
                                    {f.defects.length > 0
                                      ? f.defects.map((d) => (
                                          <span key={d.id} className="ed-dtag" style={{ fontSize: 9.5, padding: '1px 5px', marginRight: 3 }}>
                                            <i className="ti ti-bug" style={{ fontSize: 9 }} />
                                            {d.label}
                                          </span>
                                        ))
                                      : <span style={{ color: 'var(--text3)', fontSize: 10.5 }}>—</span>}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}

            {/* Effectiveness (Area J) — only honestly derivable metrics */}
            {runViews.length > 0 ? (
              <div className="panel" style={{ flexShrink: 0 }}>
                <div className="pnl-hd">
                  <i className="ti ti-target-arrow" style={{ fontSize: 13, color: 'var(--accent)' }} />
                  <span className="pnl-ttl">Effectiveness</span>
                  <span style={{ fontSize: 10, color: 'var(--text3)', marginLeft: 'auto' }}>
                    over runs in scope · “escaped defects” is not shown — the prototype data model has no release boundary to derive it from
                  </span>
                </div>
                <div className="rp-eff-row">
                  <div className="rp-eff-cell">
                    <div className="rp-eff-val">
                      {effectiveness.defectsPer100Executions === null ? '—' : effectiveness.defectsPer100Executions.toFixed(1)}
                    </div>
                    <div className="rp-eff-lbl">Defects per 100 executions</div>
                    <div className="rp-eff-note">defect links on executed cases in scope</div>
                  </div>
                  <div className="rp-eff-cell">
                    <div className="rp-eff-val">
                      {effectiveness.flakyCaseRate === null ? '—' : `${effectiveness.flakyCaseRate.toFixed(1)}%`}
                    </div>
                    <div className="rp-eff-lbl">Flaky-case rate</div>
                    <div className="rp-eff-note">
                      {effectiveness.casesWithMultipleExecutions === 0
                        ? 'needs cases executed in ≥2 runs in scope'
                        : `${effectiveness.flakyCaseCount} of ${effectiveness.casesWithMultipleExecutions} multi-run cases had both a Pass and a Fail`}
                    </div>
                  </div>
                  <div className="rp-eff-cell">
                    <div className="rp-eff-val">
                      {effectiveness.avgHoursToFirstResult === null ? '—' : `${effectiveness.avgHoursToFirstResult.toFixed(1)} h`}
                    </div>
                    <div className="rp-eff-lbl">Avg. time to first result</div>
                    <div className="rp-eff-note">
                      {effectiveness.runsWithLogData === 0
                        ? 'no execution-log timestamps in scope'
                        : `from run creation, across ${effectiveness.runsWithLogData} run${effectiveness.runsWithLogData === 1 ? '' : 's'} with log data`}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Requirements coverage (Area H) — project-wide, derived from latest results */}
            <div className="panel" style={{ flexShrink: 0 }}>
              <div className="pnl-hd">
                <i className="ti ti-checklist" style={{ fontSize: 13, color: 'var(--accent)' }} />
                <span className="pnl-ttl">Requirements coverage</span>
                <span className="pnl-ct">{requirementCoverage.length}</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', marginLeft: 'auto' }}>
                  project-wide · latest execution result per linked case
                </span>
              </div>
              {requirementCoverage.length === 0 ? (
                <div className="rp-tbl-empty">
                  No requirements in this project yet — create them from a test case's Requirements tab.
                </div>
              ) : (
                <div style={{ display: 'flex', gap: 16, padding: '10px 12px', alignItems: 'flex-start' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    <RunDonut
                      pass={coverageSummary.passing}
                      fail={coverageSummary.failing}
                      blocked={0}
                      notrun={coverageSummary.uncovered}
                      skipped={coverageSummary.notRun}
                      size={86}
                      showCompleteLabel={false}
                    />
                    <div style={{ fontSize: 9.5, color: 'var(--text3)', textAlign: 'center', maxWidth: 120 }}>
                      green: passing · red: has failures · purple: covered, not run · grey: uncovered
                    </div>
                  </div>
                  <div className="rp-tbl-scroll" style={{ flex: 1, maxHeight: 220 }}>
                    <table className="rp-tbl">
                      <thead>
                        <tr>
                          <th>Requirement</th>
                          <th>Linked cases</th>
                          <th>P · F · B · NR</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {requirementCoverage.map((cov) => {
                          return (
                            <tr key={cov.requirementId}>
                              <td><span className="rp-runkey">{cov.requirementKey}</span> {cov.title}</td>
                              <td className="rp-mono">{cov.linkedCaseCount}</td>
                              <td className="rp-mono">
                                <span style={{ color: 'var(--pass)' }}>{cov.passed}</span> ·{' '}
                                <span style={{ color: 'var(--fail)' }}>{cov.failed}</span> ·{' '}
                                <span style={{ color: 'var(--block)' }}>{cov.blocked}</span> ·{' '}
                                <span style={{ color: 'var(--text3)' }}>{cov.notRun}</span>
                              </td>
                              <td><RequirementCoverageBadge coverage={cov} /></td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </>
          )}
        </div>
        )}
      </div>
      )}
      <ExportDrawer open={exportOpen} onClose={() => setExportOpen(false)} context={exportContext} />
      {canMilestoneReport ? (
        <MilestoneReportDialog
          open={milestoneReportOpen}
          projectId={activeProject.id}
          projectKey={activeProject.key}
          initialMilestoneId={milestoneReportInitial}
          onClose={closeMilestoneReport}
        />
      ) : null}
      {reportDialog ? (
        <SavedReportDialog
          open
          mode={reportDialog.mode}
          title={reportDialog.mode === 'copy' ? 'Create similar report' : 'Edit report'}
          submitLabel={reportDialog.mode === 'copy' ? 'Save as new report' : 'Save changes'}
          initial={reportDialog.initial}
          projectName={activeProject.name}
          plans={dialogPlanOptions}
          runs={dialogRunOptions}
          unavailableScopeLabel={reportDialog.unavailableScopeLabel}
          showShare={isRealId(activeProject.id)}
          onSubmit={(values, scopeChanged) =>
            reportDialog.mode === 'copy'
              ? submitCopyDialog(values)
              : submitEditDialog(reportDialog.reportId, reportDialog.initial, values, scopeChanged)
          }
          onClose={() => setReportDialog(null)}
        />
      ) : null}
      <ConfirmDialog
        open={deleteReport != null}
        title="Delete saved report"
        message={`Delete saved report “${deleteReport?.name ?? ''}”?`}
        confirmLabel="Delete report"
        severity="danger"
        onConfirm={() => {
          if (deleteReport) {
            const reportId = deleteReport.id
            void deleteSavedReport(reportId).then((ok) => {
              if (ok) setActiveReportId((current) => (current === reportId ? null : current))
            })
          }
          setDeleteReport(null)
        }}
        onCancel={() => setDeleteReport(null)}
      />
    </div>
  )
}

function KpiCard({
  color,
  icon,
  value,
  label,
  note,
  delta,
}: {
  color: string
  icon: string
  value: string
  label: string
  note?: string
  delta?: { value: number; unit: string; vs: string; invert?: boolean }
}) {
  let deltaEl: React.ReactNode = null
  if (delta) {
    const up = delta.value >= 0
    const good = delta.invert ? !up : up
    deltaEl = (
      <div className={`mt ${good ? 'mt-up' : 'mt-dn'}`}>
        {up ? '▲' : '▼'} {Math.abs(delta.value).toFixed(delta.unit === 'pp' ? 1 : 0)}
        {delta.unit ? ` ${delta.unit}` : ''} vs {delta.vs}
      </div>
    )
  }
  return (
    <div className={`mc ${color}`}>
      <div className="mc-head">
        <div>
          <div className="mv">{value}</div>
          <div className="ml">{label}</div>
        </div>
        <div className="mc-ic"><i className={`ti ${icon}`} /></div>
      </div>
      {deltaEl ?? (note ? <div className="mt">{note}</div> : null)}
    </div>
  )
}

function StatusSparkline({ statuses }: { statuses: ExecStatus[] }) {
  return (
    <span className="rp-spark" title={statuses.join(' → ')}>
      {statuses.map((s, i) => (
        <span key={i} className="rp-spark-cell" style={{ background: STATUS_COLOR[s] }} />
      ))}
    </span>
  )
}

const CHART_W = 520
const CHART_H = 180
const PAD_L = 34
const PAD_R = 12
const PAD_T = 12
const PAD_B = 28

function PassRateLineChart({
  stats,
  onPick,
}: {
  stats: ReportRunView[]
  onPick: (runId: string) => void
}) {
  const n = stats.length
  const innerW = CHART_W - PAD_L - PAD_R
  const innerH = CHART_H - PAD_T - PAD_B
  const x = (i: number) => PAD_L + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW)
  const y = (pct: number) => PAD_T + innerH - (pct / 100) * innerH

  const passPoints = stats
    .map((s, i) => (s.passRate === null ? null : `${x(i).toFixed(1)},${y(s.passRate).toFixed(1)}`))
    .filter((p): p is string => p !== null)
  const progressPoints = stats.map((s, i) => `${x(i).toFixed(1)},${y(s.progressPct).toFixed(1)}`)

  return (
    <div className="rp-chart-body">
      <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
        {[0, 25, 50, 75, 100].map((g) => (
          <g key={g}>
            <line x1={PAD_L} x2={CHART_W - PAD_R} y1={y(g)} y2={y(g)} strokeWidth={1} style={{ stroke: 'var(--chart-grid)' }} />
            <text x={PAD_L - 5} y={y(g) + 3} textAnchor="end" fontSize={8.5} style={{ fill: 'var(--chart-label)' }}>{g}%</text>
          </g>
        ))}
        {progressPoints.length > 1 ? (
          <polyline points={progressPoints.join(' ')} fill="none" strokeWidth={1.4} strokeDasharray="4 3" opacity={0.65} style={{ stroke: 'var(--chart-1)' }} />
        ) : null}
        {passPoints.length > 1 ? (
          <polyline points={passPoints.join(' ')} fill="none" strokeWidth={2} style={{ stroke: 'var(--chart-pass)' }} />
        ) : null}
        {stats.map((s, i) =>
          s.passRate === null ? null : (
            <circle
              key={s.id}
              cx={x(i)}
              cy={y(s.passRate)}
              r={4.5}
              strokeWidth={1.5}
              style={{ fill: 'var(--chart-pass)', stroke: 'var(--surface)', cursor: 'pointer' }}
              onClick={() => onPick(s.id)}
            >
              <title>{`${s.runKey} ${s.name} — ${s.passRate.toFixed(1)}% pass`}</title>
            </circle>
          ),
        )}
        {stats.map((s, i) => (
          <text key={s.id} x={x(i)} y={CHART_H - 10} textAnchor="middle" fontSize={8.5} fontFamily="ui-monospace,monospace" style={{ fill: 'var(--chart-label)' }}>
            {s.runKey}
          </text>
        ))}
      </svg>
    </div>
  )
}

function FailuresBarChart({
  stats,
  folderName,
  onPick,
}: {
  stats: ReportRunView[]
  folderName: (rootFolderId: string) => string
  onPick: (runId: string, rootFolderId: string) => void
}) {
  const rootIds = useMemo(() => {
    const set = new Set<string>()
    for (const s of stats) for (const id of Object.keys(s.failuresByRootFolder)) set.add(id)
    return [...set].sort()
  }, [stats])

  const colorFor = (rootId: string) => FOLDER_PALETTE[rootIds.indexOf(rootId) % FOLDER_PALETTE.length]
  const maxTotal = Math.max(1, ...stats.map((s) => Object.values(s.failuresByRootFolder).reduce((a, b) => a + b, 0)))

  const n = stats.length
  const innerW = CHART_W - PAD_L - PAD_R
  const innerH = CHART_H - PAD_T - PAD_B
  const slot = innerW / n
  const barW = Math.min(34, slot * 0.55)

  if (rootIds.length === 0) {
    return <div className="rp-chart-body rp-tbl-empty">No failures in scope — nothing to chart.</div>
  }

  return (
    <div className="rp-chart-body">
      <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
        {[0, 0.5, 1].map((f) => {
          const gy = PAD_T + innerH - f * innerH
          return (
            <g key={f}>
              <line x1={PAD_L} x2={CHART_W - PAD_R} y1={gy} y2={gy} strokeWidth={1} style={{ stroke: 'var(--chart-grid)' }} />
              <text x={PAD_L - 5} y={gy + 3} textAnchor="end" fontSize={8.5} style={{ fill: 'var(--chart-label)' }}>{Math.round(f * maxTotal)}</text>
            </g>
          )
        })}
        {stats.map((s, i) => {
          const cx = PAD_L + slot * i + slot / 2
          let yCursor = PAD_T + innerH
          return (
            <g key={s.id}>
              {rootIds.map((rootId) => {
                const count = s.failuresByRootFolder[rootId] ?? 0
                if (count === 0) return null
                const h = (count / maxTotal) * innerH
                yCursor -= h
                return (
                  <rect
                    key={rootId}
                    x={cx - barW / 2}
                    y={yCursor}
                    width={barW}
                    height={Math.max(1, h - 1)}
                    rx={1.5}
                    style={{ fill: colorFor(rootId), cursor: 'pointer' }}
                    onClick={() => onPick(s.id, rootId)}
                  >
                    <title>{`${s.runKey} — ${folderName(rootId)}: ${count} failed`}</title>
                  </rect>
                )
              })}
              <text x={cx} y={CHART_H - 10} textAnchor="middle" fontSize={8.5} fontFamily="ui-monospace,monospace" style={{ fill: 'var(--chart-label)' }}>
                {s.runKey}
              </text>
            </g>
          )
        })}
      </svg>
      <div className="rp-legend">
        {rootIds.map((id) => (
          <span key={id} className="rp-legend-item">
            <span className="rp-legend-dot" style={{ background: colorFor(id) }} />
            {folderName(id)}
          </span>
        ))}
      </div>
    </div>
  )
}

function DrillDownTable({
  rows,
  total,
  loading,
  error,
  hasMore,
  onLoadMore,
  onDefectLinked,
}: {
  rows: DrillRowView[]
  /** The filter's total (the server's, for a real project); rows may be fewer while pages remain. */
  total: number
  loading: boolean
  error: unknown
  hasMore: boolean
  onLoadMore: () => void
  /** WI-133: refetch the shown rows, so a defect just linked appears on its row. */
  onDefectLinked?: () => void
}) {
  const { activeProject, loadDefectsPage, registerDefectOnExecution } = useFresh()
  // BUG-316: Link defect creates or links a Jira issue (defects.create); above the early return (rules of hooks).
  const { canCreateDefects, loaded: roleLoaded, failed: roleFailed } = useRealProjectRole(activeProject.id)
  const [linkingKey, setLinkingKey] = useState<string | null>(null)
  // WI-147: closing this row's panel, or opening another row's, asks over a typed Create Jira issue form.
  const confirmUnsaved = useConfirmUnsaved()

  if (rows.length === 0) {
    if (loading) return <div className="rp-tbl-empty">Loading results…</div>
    if (error) {
      return (
        <div className="rp-tbl-empty" role="alert">
          Couldn't load these results from the server.{' '}
          <button type="button" className="btn" style={{ fontSize: 10.5, padding: '2px 8px' }} onClick={onLoadMore}>
            Retry
          </button>
        </div>
      )
    }
    return <div className="rp-tbl-empty">No executions match the current drill-down filters.</div>
  }

  return (
    <div className="rp-tbl-scroll" style={{ maxHeight: linkingKey ? 560 : 320 }}>
      <table className="rp-tbl">
        <thead>
          <tr>
            <th>Case</th>
            <th>Run</th>
            <th>Result</th>
            <th>Tested by</th>
            <th>Defects</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const rowKey = `${row.runId}:${row.caseId}`
            // VF-33l (2026-09-16): Riley confirmed Testlane should match Testiny, which does not
            // restrict defect create/link to Failed/Blocked results -- gate on run-sealed only.
            const canLink = !row.runSealed && canCreateDefects
            const panelOpen = linkingKey === rowKey
            return (
              <Fragment key={rowKey}>
                <tr>
                  <td><span className="rp-runkey">{row.caseKey}</span> {row.caseTitle}</td>
                  <td className="rp-mono">{row.runKey}</td>
                  <td>
                    <span className="rp-status" style={{ color: STATUS_COLOR[row.status] }}>{row.status}</span>
                  </td>
                  <td>{row.testedBy ?? '—'}</td>
                  <td>
                    {row.defects.length > 0
                      ? row.defects.map((d) => (
                          <span key={d.id} className="ed-dtag" style={{ fontSize: 9.5, padding: '1px 5px', marginRight: 3 }}>
                            <i className="ti ti-bug" style={{ fontSize: 9 }} />
                            {d.label}
                          </span>
                        ))
                      : <span style={{ color: 'var(--text3)', fontSize: 10.5 }}>—</span>}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button
                      type="button"
                      className="btn"
                      style={{ fontSize: 10, padding: '2px 7px' }}
                      disabled={!canLink}
                      title={
                        row.runSealed
                          ? 'Run is closed — re-open it to link defects'
                          : !canCreateDefects
                            ? roleBlockedTitle({ loaded: roleLoaded, failed: roleFailed }, LINK_DEFECT_BLOCKED_TITLE)
                            : 'Create or link a Jira issue for this execution'
                      }
                      onClick={() => {
                        const toggle = () => setLinkingKey(panelOpen ? null : rowKey)
                        if (confirmUnsaved(toggle, { scopeId: JIRA_LINK_CREATE_GUARD_ID })) toggle()
                      }}
                    >
                      <i className="ti ti-bug" style={{ fontSize: 10 }} /> {panelOpen ? 'Close' : 'Link defect'}
                    </button>
                  </td>
                </tr>
                {panelOpen ? (
                  <tr>
                    <td colSpan={6} style={{ padding: '8px 10px 12px' }}>
                      {isRealId(activeProject.id) ? (
                        <JiraLinkCreatePanel
                          projectId={activeProject.id}
                          itemType="defects"
                          runContext={{ testRunId: row.runId, testCaseId: row.caseId }}
                          onLinked={({ defectId }) => {
                            if (!defectId) return
                            void loadDefectsPage({ limit: 200, offset: 0 }).then(() => {
                              registerDefectOnExecution(row.runId, row.caseId, defectId)
                              setLinkingKey(null)
                              onDefectLinked?.()
                            })
                          }}
                        />
                      ) : (
                        <div style={{ fontSize: 12, color: 'var(--text3)' }}>
                          Jira linking requires a real (persisted) project.
                        </div>
                      )}
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            )
          })}
        </tbody>
      </table>
      {hasMore || (loading && rows.length > 0) || error ? (
        <div className="rp-drill-more" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px' }}>
          <span style={{ fontSize: 11, color: 'var(--text3)' }}>
            Showing {rows.length} of {total}
          </span>
          {error ? (
            <span role="alert" style={{ fontSize: 11, color: 'var(--fail)' }}>Couldn't load more results.</span>
          ) : null}
          {hasMore || error ? (
            <button type="button" className="btn" style={{ fontSize: 10.5, padding: '2px 8px' }} disabled={loading} onClick={onLoadMore}>
              {loading ? 'Loading…' : `Load more (${Math.min(DRILL_DOWN_PAGE, Math.max(0, total - rows.length))})`}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
