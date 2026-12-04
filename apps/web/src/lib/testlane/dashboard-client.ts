/**
 * dashboard-client.ts
 *
 * Server-computed dashboard summary. `GET /api/projects/:id/dashboard`
 * (`DashboardService.getDashboardSummary`) counts in SQL: grouped
 * `test_run_cases.status`, `COUNT(*)` on active cases, `COUNT(DISTINCT
 * test_case_id)` for coverage, plus assignee / coverage / open-run /
 * needs-attention summary rows, and (WI-133) the weekly counts and the
 * pass-rate trend; `GET …/dashboard/results-over-time` counts the Results
 * over time chart. Milestones stay client-derived. The result is component
 * state — it is not dispatched into DemoState and is not persisted.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { DashboardLayout } from '@/fresh/data/demo-model'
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

export interface RealDashboardAssigneeBar {
  name: string
  passed: number
  failed: number
  blocked: number
  skipped: number
  total: number
}

export interface RealDashboardCoverageRow {
  label: string
  pct: number
}

export interface RealDashboardOpenRunRow {
  runId: string
  runKey: string
  name: string
  planName: string | null
  due: string | null
  runAssigneeNames: string[]
  assignee: string
  pass: number
  fail: number
  blocked: number
  skipped: number
  notRun: number
  total: number
  executed: number
}

export interface RealDashboardUnlinkedFailure {
  key: string
  runKey: string
  caseKey: string
  title: string
  priority: 'Critical' | 'High' | 'Medium' | 'Low'
  runName: string
  testedBy?: string
  testedAt?: string
}

/** JSON-serialised DashboardSummary from packages/db/services/DashboardService.ts. */
export interface RealDashboardSummary {
  activeRunCount: number
  passRatePct: number
  openFailureCount: number
  unlinkedFailureCount: number
  runCoveragePct: number
  totalCaseCount: number
  resultBreakdown: {
    pass: number
    fail: number
    blocked: number
    skip: number
    notRun: number
  }
  assigneeBars: RealDashboardAssigneeBar[]
  coverageRows: RealDashboardCoverageRow[]
  openRuns: RealDashboardOpenRunRow[]
  unlinkedFailures: RealDashboardUnlinkedFailure[]
  /** WI-133: optional, so an older server's answer still parses (the screen counts them locally then). */
  blockedWithDefects?: number
  runsDueThisWeek?: number
  passedThisWeek?: number
  failedThisWeek?: number
  hasExecutionHistory?: boolean
  passTrend?: { values: number[]; isFlatFallback: boolean }
}

/** WI-133: one point of Results over time, cumulative from the window's start. */
export interface RealDashboardResultsPoint {
  at: string
  passed: number
  failed: number
  blocked: number
  skipped: number
}

export async function fetchRealDashboardResultsOverTime(
  projectId: string,
  { start, end, buckets }: { start: number; end: number; buckets: number },
): Promise<RealDashboardResultsPoint[]> {
  const params = new URLSearchParams({
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    buckets: String(buckets),
  })
  const data = await parseResponse<{ points: RealDashboardResultsPoint[] }>(
    await testlaneFetch(`/api/projects/${projectId}/dashboard/results-over-time?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
  return data.points
}

export async function fetchRealDashboardSummary(
  projectId: string,
): Promise<RealDashboardSummary> {
  return parseResponse<RealDashboardSummary>(
    await testlaneFetch(`/api/projects/${projectId}/dashboard`, { credentials: 'same-origin' }),
  )
}

export interface RealDashboardPreset {
  id: string
  projectId: string
  createdBy: string
  name: string
  order: string[]
  hidden: string[]
  grid: DashboardLayout['grid']
  createdAt: string
  updatedAt: string
}

export async function fetchRealDashboardPresets(
  projectId: string,
): Promise<RealDashboardPreset[]> {
  const data = await parseResponse<{ presets: RealDashboardPreset[] }>(
    await testlaneFetch(`/api/projects/${projectId}/dashboard-layout-presets`, {
      credentials: 'same-origin',
    }),
  )
  return data.presets
}

export async function createRealDashboardPreset(
  projectId: string,
  input: { name: string; order: string[]; hidden: string[]; grid: DashboardLayout['grid'] },
): Promise<RealDashboardPreset> {
  return parseResponse<RealDashboardPreset>(
    await testlaneFetch(`/api/projects/${projectId}/dashboard-layout-presets`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  )
}

export async function renameRealDashboardPreset(
  projectId: string,
  presetId: string,
  name: string,
): Promise<RealDashboardPreset> {
  return parseResponse<RealDashboardPreset>(
    await testlaneFetch(`/api/projects/${projectId}/dashboard-layout-presets/${presetId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  )
}

export async function deleteRealDashboardPreset(
  projectId: string,
  presetId: string,
): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/dashboard-layout-presets/${presetId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}