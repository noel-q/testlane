import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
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

export type MyWorkCaseStatus = 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'
export type MyWorkRunStatus = 'active' | 'sealed' | 'archived'
export type MyWorkCaseSortBy = 'caseKey' | 'title' | 'status'
export type MyWorkSortDir = 'asc' | 'desc'

export interface RealMyWorkCaseRow {
  testRunCaseId: string
  caseKey: string
  title: string
  status: MyWorkCaseStatus
  position: number
  /** BUG-116: the case's own created and last-modified times (ISO), for the case ID hover card. */
  caseCreatedAt: string
  caseUpdatedAt: string
}

export interface RealMyWorkCaseCounts {
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
  total: number
}

export interface RealMyWorkRunSummary {
  runId: string
  runKey: string
  runTitle: string
  runStatus: MyWorkRunStatus
  counts: RealMyWorkCaseCounts
}

export interface MyWorkFilters {
  status?: MyWorkCaseStatus
  runId?: string
  completed?: boolean
  includeClosed?: boolean
  q?: string
}

function appendMyWorkFilters(params: URLSearchParams, filters: MyWorkFilters): void {
  if (filters.status) params.set('status', filters.status)
  if (filters.runId) params.set('runId', filters.runId)
  if (filters.completed !== undefined) params.set('completed', String(filters.completed))
  if (filters.includeClosed) params.set('includeClosed', 'true')
  if (filters.q) params.set('q', filters.q)
}

export async function fetchRealMyWork(
  projectId: string,
  options?: { assigneeUserId?: string; filters?: MyWorkFilters },
): Promise<RealMyWorkRunSummary[]> {
  const params = new URLSearchParams()
  if (options?.assigneeUserId) params.set('assigneeUserId', options.assigneeUserId)
  appendMyWorkFilters(params, options?.filters ?? {})
  const qs = params.toString()
  const data = await parseResponse<{ runs: RealMyWorkRunSummary[] }>(
    await testlaneFetch(`/api/projects/${projectId}/my-work${qs ? `?${qs}` : ''}`, {
      credentials: 'same-origin',
    }),
  )
  return data.runs
}

export async function fetchRealMyWorkRunCases(
  projectId: string,
  runId: string,
  options: {
    limit: number
    offset: number
    sortBy?: MyWorkCaseSortBy
    sortDir?: MyWorkSortDir
    assigneeUserId?: string
    filters?: MyWorkFilters
  },
): Promise<{ cases: RealMyWorkCaseRow[]; hasMore: boolean; total: number }> {
  const params = new URLSearchParams({
    limit: String(options.limit),
    offset: String(options.offset),
  })
  if (options.sortBy) params.set('sortBy', options.sortBy)
  if (options.sortDir) params.set('sortDir', options.sortDir)
  if (options.assigneeUserId) params.set('assigneeUserId', options.assigneeUserId)
  appendMyWorkFilters(params, options.filters ?? {})
  return parseResponse<{ cases: RealMyWorkCaseRow[]; hasMore: boolean; total: number }>(
    await testlaneFetch(`/api/projects/${projectId}/my-work/runs/${runId}/cases?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}
