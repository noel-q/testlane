/**
 * report-share-client.ts — Task 12 shareable report links.
 */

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

/** Server-authored snapshot shape (`ReportShareSnapshot` in packages/db). */
export interface ReportShareSnapshotPayload {
  projectName: string
  title: string
  scopeLabel: string
  kpis: {
    passRate: number | null
    runCoveragePct: number
    coveredCaseCount: number
    totalCaseCount: number
    openFailures: number
    blocked: number
    executedCount: number
    passedCount: number
  }
  runs: Array<{
    runKey: string
    name: string
    passed: number
    failed: number
    blocked: number
    skipped: number
    notRun: number
    total: number
    passRate: number | null
  }>
  topFailing: Array<{
    caseKey: string
    title: string
    failCount: number
  }>
  effectiveness: {
    defectsPer100Executions: number | null
    flakyCaseRate: number | null
    flakyCaseCount: number
    avgHoursToFirstResult: number | null
  } | null
}

export interface RealReportShare {
  id: string
  projectId: string
  token: string
  title: string
  scopeType: string
  scopeId: string | null
  rangeRuns: number
  compare: boolean
  createdBy: string | null
  createdAt: string
  expiresAt: string
  revokedAt: string | null
  urlPath: string
}

export interface PublicReportSharePayload {
  title: string
  createdAt: string
  expiresAt: string
  snapshot: ReportShareSnapshotPayload
}

export async function createRealReportShare(
  projectId: string,
  body: {
    title: string
    scopeType: 'project' | 'plan' | 'run'
    scopeId?: string | null
    rangeRuns: number
    compare: boolean
  },
): Promise<RealReportShare> {
  return parseResponse<RealReportShare>(
    await testlaneFetch(`/api/projects/${projectId}/report-shares`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function emailRealReportShare(
  projectId: string,
  body: {
    to: string
    title: string
    scopeType: 'project' | 'plan' | 'run'
    scopeId?: string | null
    rangeRuns: number
    compare: boolean
  },
): Promise<RealReportShare> {
  return parseResponse<RealReportShare>(
    await testlaneFetch(`/api/projects/${projectId}/report-shares/email`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function fetchRealReportShares(projectId: string): Promise<RealReportShare[]> {
  const data = await parseResponse<{ shares: RealReportShare[] }>(
    await testlaneFetch(`/api/projects/${projectId}/report-shares`, { credentials: 'same-origin' }),
  )
  return data.shares
}

export async function revokeRealReportShare(projectId: string, shareId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/report-shares/${shareId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

export async function fetchPublicReportShare(token: string): Promise<PublicReportSharePayload> {
  return parseResponse<PublicReportSharePayload>(
    await testlaneFetch(`/api/share/reports/${encodeURIComponent(token)}`, {
      credentials: 'omit',
    }),
  )
}
