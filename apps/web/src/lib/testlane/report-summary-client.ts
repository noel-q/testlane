/**
 * report-summary-client.ts
 *
 * The Reports screen's numbers, counted on the server (WI-133, Reports half). `GET /api/projects/:id/reports/summary`
 * (`ReportSummaryService.getReportSummary`) answers the KPI strip, the charts, Run summaries, Top failing cases,
 * Effectiveness and Requirements coverage for a scope and range; `GET …/reports/drill-down` pages the drill-down.
 * Answers are component state: never dispatched into DemoState, never persisted (the ~5 MiB cache).
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { ReportScopeType } from '@/fresh/data/demo-model'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

/** The server's executed statuses; map with `LEGACY_TO_EXEC` for the screen. */
export type RealReportResultStatus = 'pass' | 'fail' | 'blocked' | 'skip'

export interface RealReportScope {
  scopeType: ReportScopeType
  scopeId?: string
  /** The last N runs (0 = all). */
  rangeRuns: number
}

export interface RealReportSummaryRun {
  id: string
  runKey: string
  name: string
  planName: string | null
  status: 'active' | 'sealed' | 'archived'
  createdAt: string
  total: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
  passRate: number | null
  progressPct: number
  /** Failed results per top-level folder id (`__unfiled__` when none). */
  failuresByRootFolder: Record<string, number>
}

export interface RealReportKpis {
  passRate: number | null
  runCoveragePct: number
  coveredCaseCount: number
  totalCaseCount: number
  openFailures: number
  blocked: number
  avgCasesPerDay: number | null
  executedCount: number
  passedCount: number
}

export interface RealReportDefectLabel {
  id: string
  label: string
}

export interface RealReportFailingCase {
  caseId: string
  caseKey: string
  title: string
  failCount: number
  lastStatuses: RealReportResultStatus[]
  defects: RealReportDefectLabel[]
}

export interface RealReportEffectiveness {
  defectsPer100Executions: number | null
  flakyCaseRate: number | null
  flakyCaseCount: number
  casesWithMultipleExecutions: number
  avgHoursToFirstResult: number | null
  runsWithLogData: number
}

export interface RealReportRequirementCoverage {
  requirementId: string
  requirementKey: string
  title: string
  linkedCaseCount: number
  passed: number
  failed: number
  blocked: number
  notRun: number
  status: 'uncovered' | 'not_run' | 'passing' | 'has_failures'
}

/** JSON-serialised ReportSummary from packages/db/services/ReportSummaryService.ts. */
export interface RealReportSummary {
  scopeLabel: string
  totalCaseCount: number
  runs: RealReportSummaryRun[]
  rootFolders: Array<{ id: string; name: string }>
  kpis: RealReportKpis
  topFailing: RealReportFailingCase[]
  effectiveness: RealReportEffectiveness
  requirementCoverage: RealReportRequirementCoverage[]
}

export interface RealReportDrillDownFilter {
  runId?: string
  rootFolderId?: string
  statuses?: RealReportResultStatus[]
}

export interface RealReportDrillDownRow {
  runId: string
  runKey: string
  runName: string
  runSealed: boolean
  runCaseId: string
  caseId: string
  caseKey: string
  caseTitle: string
  rootFolderId: string
  status: RealReportResultStatus
  testedBy: string | null
  testedAt: string | null
  defects: RealReportDefectLabel[]
}

export interface RealReportDrillDownPage {
  rows: RealReportDrillDownRow[]
  total: number
}

function scopeParams(scope: RealReportScope): URLSearchParams {
  const params = new URLSearchParams({ scopeType: scope.scopeType, rangeRuns: String(scope.rangeRuns) })
  if (scope.scopeType !== 'project' && scope.scopeId) params.set('scopeId', scope.scopeId)
  return params
}

export async function fetchRealReportSummary(
  projectId: string,
  scope: RealReportScope,
): Promise<RealReportSummary> {
  return parseResponse<RealReportSummary>(
    await testlaneFetch(`/api/projects/${projectId}/reports/summary?${scopeParams(scope).toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

export async function fetchRealReportDrillDown(
  projectId: string,
  scope: RealReportScope,
  filter: RealReportDrillDownFilter,
  page: { limit?: number; offset?: number } = {},
): Promise<RealReportDrillDownPage> {
  const params = scopeParams(scope)
  if (filter.runId) params.set('runId', filter.runId)
  if (filter.rootFolderId) params.set('rootFolderId', filter.rootFolderId)
  if (filter.statuses && filter.statuses.length > 0) params.set('statuses', filter.statuses.join(','))
  if (page.limit !== undefined) params.set('limit', String(page.limit))
  if (page.offset !== undefined) params.set('offset', String(page.offset))
  return parseResponse<RealReportDrillDownPage>(
    await testlaneFetch(`/api/projects/${projectId}/reports/drill-down?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}
