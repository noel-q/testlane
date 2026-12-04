/**
 * milestone-report-client.ts: PRJA-4345 (milestone report generation). The typed client for
 * `/api/projects/[projectId]/milestone-reports` (the contract in
 * internal notes, "API contract").
 *
 * The types are a client copy of the server's (the web app can't import packages/db/services/**): keep them in step.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { RunReportOptions } from '@/fresh/data/report-options'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

export type MilestoneReportFormat = 'pdf' | 'docx' | 'xlsx' | 'csv' | 'html'
export const MILESTONE_REPORT_FORMATS: MilestoneReportFormat[] = ['pdf', 'docx', 'xlsx', 'csv', 'html']

/** WI-160's run report options; missing keys take its defaults on the server. */
export type PartialRunReportOptions = Partial<Omit<RunReportOptions, 'details'>> & {
  details?: Partial<RunReportOptions['details']>
}

export interface MilestoneReportConfig {
  milestoneId: string
  /** 1..500, each a qualifying run of the milestone. */
  runIds: string[]
  format: MilestoneReportFormat
  options?: PartialRunReportOptions
  /** IANA; dates print in it (default UTC). */
  timeZone?: string
}

export type MilestoneReportStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface MilestoneReportView {
  id: string
  projectId: string
  /** Kept if the milestone is later deleted (`id` null then). */
  milestone: { id: string | null; ref: string; title: string }
  format: MilestoneReportFormat
  status: MilestoneReportStatus
  /** Run cases. */
  processed: number
  total: number
  fileName: string
  byteSize: number | null
  error: string | null
  createdBy: { id: string | null; name: string }
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  expiresAt: string | null
  expired: boolean
  /** For the caller. */
  canCancel: boolean
  runCount: number
}

/** packages/db/services/milestone-rollup.ts's MilestoneSummaryCounts: unfiltered, with the completion rate. */
export interface MilestoneSummaryCounts {
  runs: { total: number; manual: number; automated: number; open: number; closed: number }
  results: { total: number; passed: number; failed: number; blocked: number; skipped: number; notRun: number }
  /** Each status's share of all run cases, in percent with two decimals. */
  percentages: { passed: number; failed: number; blocked: number; skipped: number; notRun: number }
  /** Run cases not `not_run` ÷ all run cases, in percent with two decimals; null when there are none. */
  completionRate: number | null
  defectCount: number
  requirementCount: number
}

export interface MilestoneReportPreview {
  milestone: {
    id: string
    ref: string
    title: string
    status: 'active' | 'closed'
    startAt: string | null
    dueAt: string | null
  }
  summary: MilestoneSummaryCounts
  runs: Array<{ id: string; ref: string; title: string; status: string; resultCount: number; filteredCount: number }>
  /** After the filter: distinct test cases; run cases. */
  totals: { cases: number; results: number }
  /** In print order; columns for table sections. */
  sections: Array<{ key: string; title: string; columns: string[] }>
  /** The first 10 result rows, HTML as printed, with the report CSS. Server HTML: only ever in a sandboxed iframe. */
  sampleHtml: string
  capExceeded: null | { limit: number; count: number; message: string }
}

export interface MilestoneReportPage {
  items: MilestoneReportView[]
  nextCursor: string | null
}

/** A TestlaneApiError that also carries the HTTP status (the dialog closes on 403; the list says Expired on 410). */
export class MilestoneReportApiError extends TestlaneApiError {
  constructor(
    code: string,
    message: string,
    public readonly status: number,
  ) {
    super(code, message)
    this.name = 'MilestoneReportApiError'
  }
}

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

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/milestone-reports`

function postJson(url: string, body: unknown): Promise<Response> {
  return testlaneFetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export async function previewMilestoneReport(projectId: string, config: MilestoneReportConfig): Promise<MilestoneReportPreview> {
  return parse<MilestoneReportPreview>(await postJson(`${base(projectId)}/preview`, config))
}

export async function startMilestoneReport(projectId: string, config: MilestoneReportConfig): Promise<MilestoneReportView> {
  const data = await parse<{ report: MilestoneReportView }>(await postJson(base(projectId), config))
  return data.report
}

export async function listMilestoneReports(
  projectId: string,
  opts: { cursor?: string | null; limit?: number } = {},
): Promise<MilestoneReportPage> {
  const params = new URLSearchParams()
  if (opts.cursor) params.set('cursor', opts.cursor)
  params.set('limit', String(Math.min(opts.limit ?? 50, 50)))
  return parse<MilestoneReportPage>(
    await testlaneFetch(`${base(projectId)}?${params.toString()}`, { credentials: 'same-origin' }),
  )
}

export async function getMilestoneReport(projectId: string, reportId: string): Promise<MilestoneReportView> {
  const data = await parse<{ report: MilestoneReportView }>(
    await testlaneFetch(`${base(projectId)}/${encodeURIComponent(reportId)}`, { credentials: 'same-origin' }),
  )
  return data.report
}

export async function cancelMilestoneReport(projectId: string, reportId: string): Promise<MilestoneReportView> {
  const data = await parse<{ report: MilestoneReportView }>(
    await postJson(`${base(projectId)}/${encodeURIComponent(reportId)}/cancel`, {}),
  )
  return data.report
}

/** Testlane's download route (302 to the file). Navigate to it; never fetch the file into memory. */
export function milestoneReportDownloadUrl(projectId: string, reportId: string): string {
  return `${base(projectId)}/${encodeURIComponent(reportId)}/download`
}

/** The format choice's labels and one-line descriptions (task-01, Decided). */
export const MILESTONE_REPORT_FORMAT_INFO: Record<MilestoneReportFormat, { label: string; description: string }> = {
  pdf: { label: 'PDF', description: 'A printable document' },
  docx: { label: 'DOCX', description: 'An editable Word document' },
  xlsx: { label: 'XLSX', description: 'A workbook: summary, results, and comments and history when chosen' },
  csv: { label: 'CSV', description: 'One row per result' },
  html: { label: 'HTML', description: 'A web page you can print' },
}

