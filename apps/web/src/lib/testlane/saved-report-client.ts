/**
 * saved-report-client.ts — N-WI-9 (Reports: save reports on the server). Shaped like filter-client.ts.
 * The server decides who sees and may change each report (`isMine`, `canEdit`); the screen only reads them.
 */

import type { ReportScopeType, SavedReport } from '@/fresh/data/demo-model'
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

export interface RealSavedReport {
  id: string
  projectId: string
  name: string
  /** WI-212: null when the report has none. */
  description: string | null
  scopeType: ReportScopeType
  scopeId: string | null
  rangeRuns: number
  compare: boolean
  isShared: boolean
  createdBy: string | null
  createdByName: string | null
  isMine: boolean
  canEdit: boolean
  createdAt: string
  updatedAt: string
}

export interface SavedReportCreateBody {
  name: string
  description?: string | null
  scopeType: ReportScopeType
  scopeId?: string | null
  rangeRuns: number
  compare: boolean
  isShared?: boolean
}

export function realSavedReportToLocal(r: RealSavedReport): SavedReport {
  return {
    id: r.id,
    projectId: r.projectId,
    name: r.name,
    ...(r.description ? { description: r.description } : {}),
    scopeType: r.scopeType,
    ...(r.scopeId ? { scopeId: r.scopeId } : {}),
    rangeRuns: r.rangeRuns,
    compare: r.compare,
    createdAt: r.createdAt,
    isShared: r.isShared,
    isMine: r.isMine,
    canEdit: r.canEdit,
    createdByName: r.createdByName,
  }
}

const base = (projectId: string) => `/api/projects/${projectId}/saved-reports`

export async function fetchRealSavedReports(projectId: string): Promise<RealSavedReport[]> {
  const data = await parseResponse<{ reports: RealSavedReport[] }>(
    await testlaneFetch(base(projectId), { credentials: 'same-origin' }),
  )
  return data.reports
}

export async function createRealSavedReport(
  projectId: string,
  body: SavedReportCreateBody,
): Promise<RealSavedReport> {
  return parseResponse<RealSavedReport>(
    await testlaneFetch(base(projectId), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** WI-212: any subset of a saved report's fields; a scope goes as a pair (`scopeType` with `scopeId`). */
export interface SavedReportPatch {
  name?: string
  description?: string | null
  scopeType?: ReportScopeType
  scopeId?: string | null
  rangeRuns?: number
  compare?: boolean
  isShared?: boolean
}

export async function updateRealSavedReport(
  projectId: string,
  reportId: string,
  patch: SavedReportPatch,
): Promise<RealSavedReport> {
  return parseResponse<RealSavedReport>(
    await testlaneFetch(`${base(projectId)}/${reportId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  )
}

export async function deleteRealSavedReport(projectId: string, reportId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`${base(projectId)}/${reportId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}
