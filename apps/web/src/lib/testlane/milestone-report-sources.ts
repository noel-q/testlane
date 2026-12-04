/**
 * milestone-report-sources.ts: PRJA-4345. What the milestone report dialog picks from: the project's milestones
 * (`GET /api/projects/[projectId]/milestones`, N-WI-21 part 1) and one milestone's runs
 * (`GET /api/runs/summaries?milestoneId=`). Fetched when the dialog opens; never kept in client state (§1).
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { testlaneFetch } from './fetch'
import { MilestoneReportApiError } from './milestone-report-client'

export interface MilestoneOption {
  id: string
  /** `MS-<n>`. */
  ref: string
  title: string
  status: 'active' | 'closed'
  dueAt: string | null
  runCount: number
}

export interface MilestoneRunOption {
  id: string
  runRef: string
  title: string
  status: 'active' | 'sealed' | 'archived'
  /** The run's result rows (run cases). */
  resultCount: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
  createdAt: string
}

/** The server's run limit for one report (`MILESTONE_RUNS_MAX`). */
export const MILESTONE_REPORT_RUNS_MAX = 500

async function parse<T>(res: Response): Promise<T> {
  let json: ApiSuccessBody<T> | ApiErrorBody | null = null
  try {
    json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  } catch {
    json = null
  }
  if (!res.ok) {
    const err = json && 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText || 'Request failed.' }
    throw new MilestoneReportApiError(err.code, err.message, res.status)
  }
  return (json as ApiSuccessBody<T>).data
}

interface RawMilestone {
  id: string
  ref: string
  title: string
  status: 'active' | 'closed'
  dueAt: string | null
  runCount?: number
  runs?: { total: number }
}

/** Open milestones first by due date (undated last), then closed ones the same way. */
export function sortMilestoneOptions(list: MilestoneOption[]): MilestoneOption[] {
  const due = (m: MilestoneOption) => (m.dueAt ? Date.parse(m.dueAt) : Number.POSITIVE_INFINITY)
  return [...list].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1
    const d = due(a) - due(b)
    if (d !== 0) return d
    return a.ref.localeCompare(b.ref, undefined, { numeric: true })
  })
}

export async function fetchMilestoneOptions(projectId: string): Promise<MilestoneOption[]> {
  const data = await parse<{ milestones: RawMilestone[] }>(
    await testlaneFetch(`/api/projects/${encodeURIComponent(projectId)}/milestones?sort=dueAt`, { credentials: 'same-origin' }),
  )
  return sortMilestoneOptions(
    data.milestones.map((m) => ({
      id: m.id,
      ref: m.ref,
      title: m.title,
      status: m.status,
      dueAt: m.dueAt,
      runCount: m.runCount ?? m.runs?.total ?? 0,
    })),
  )
}

interface RawRunSummary {
  id: string
  runRef: string
  title: string
  status: 'active' | 'sealed' | 'archived'
  createdAt: string
  caseCounts: { total: number; passed: number; failed: number; blocked: number; skipped: number; notRun: number }
}

/** One milestone's runs, archived ones left out, oldest first (the report's print order). Pages of 100 up to 500. */
export async function fetchMilestoneRunOptions(projectId: string, milestoneId: string): Promise<MilestoneRunOption[]> {
  const out: RawRunSummary[] = []
  let before: string | undefined
  let beforeId: string | undefined
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ projectId, milestoneId, limit: '100' })
    if (before && beforeId) {
      params.set('before', before)
      params.set('beforeId', beforeId)
    }
    const data = await parse<{ runs: RawRunSummary[] }>(
      await testlaneFetch(`/api/runs/summaries?${params.toString()}`, { credentials: 'same-origin' }),
    )
    out.push(...data.runs)
    if (data.runs.length < 100 || out.length >= MILESTONE_REPORT_RUNS_MAX * 2) break
    const last = data.runs[data.runs.length - 1]
    before = last.createdAt
    beforeId = last.id
  }
  return out
    .filter((r) => r.status !== 'archived')
    .map((r) => ({
      id: r.id,
      runRef: r.runRef,
      title: r.title,
      status: r.status,
      resultCount: r.caseCounts.total,
      passed: r.caseCounts.passed,
      failed: r.caseCounts.failed,
      blocked: r.caseCounts.blocked,
      skipped: r.caseCounts.skipped,
      notRun: r.caseCounts.notRun,
      createdAt: r.createdAt,
    }))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
}
