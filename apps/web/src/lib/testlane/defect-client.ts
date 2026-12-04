/**
 * defect-client.ts
 *
 * Real-backend defect ENTITY CRUD + internal defect linking to a run-case
 * execution (new-tables candidate, Phase E). Two route families:
 *   - defect entities live under /api/projects/[projectId]/defects (nested,
 *     real NextAuth session cookie auth — resolveSessionActor server-side),
 *     mirroring requirement-client.ts.
 *   - the internal LINK goes to /api/runs/[runId]/cases/[runCaseId]/defects
 *     (flat /api/runs/* family, session-first-with-dev-header auth), the same
 *     endpoint external defect linking already uses — we just additionally send
 *     defectId. External linking (defectRef only, no defectId) is untouched.
 *
 * Adapters owned here (same split as requirement-client):
 *   - status: the DB enum is lowercase ('open','in_progress',…); the fresh
 *     app's Defect model uses a Capitalized/spaced DefectStatus
 *     ('Open','In progress','Resolved','Closed'). Converted both ways — note the
 *     EXACT 'In progress' (space, lowercase p) <-> 'in_progress' mapping.
 *   - defectKey: the server's defectRef ('DEF-1', unpadded) is used directly as
 *     the frontend defectKey — same convention as caseRef→caseKey /
 *     requirementRef→requirementKey.
 *   - source: always 'Local' (the frontend Defect model's only value).
 */

import type { Defect, DefectRunLink, DefectSeverity, DefectStatus } from '@/fresh/data/demo-model'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'
import { toExecStatus, type RealCaseResultStatus } from './run-client'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

// ---------------------------------------------------------------------------
// Server DTO shapes (JSON-serialised DefectSummary from
// packages/db/services/DefectService.ts — Dates arrive as ISO strings)
// ---------------------------------------------------------------------------

export type RealDefectStatus = 'open' | 'in_progress' | 'resolved' | 'closed'

export type RealDefectSource = 'local' | 'jira'

export interface RealDefect {
  id: string
  defectRef: string
  projectId: string
  title: string
  description: string | null
  status: RealDefectStatus
  severity: DefectSeverity
  source: RealDefectSource
  externalKey?: string | null
  externalUrl?: string | null
  externalSummary?: string | null
  externalStatus?: string | null
  externalType?: string | null
  externalPriority?: string | null
  externalAssignee?: string | null
  /** WI-154: Jira's status category key (`new`, `indeterminate`, `done`); null for rows not loaded from Jira. */
  /** BUG-387: when the issue last changed in Jira, live from the last list load; never stored. */
  externalUpdatedAt?: string | null
  externalStatusCategory?: string | null
  /** WI-154: Jira's issue type hierarchy level (−1 sub-task, 0 standard, 1+ epic). */
  externalTypeLevel?: number | null
  lastSyncedAt?: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  caseIds?: string[]
  /** BUG-243: active execution links in this project's runs (not in the Recycle Bin), newest first. */
  runLinks?: RealDefectRunLink[]
}

export interface RealDefectRunLink {
  testRunId: string
  runRef: string
  runTitle: string
  testRunCaseId: string
  testCaseId: string
  caseRef: string
  caseTitle: string
  status: RealCaseResultStatus
}

/** BUG-302: a server run link row, in the frontend shape (as `realDefectToLocal` maps `runLinks`). */
export function realDefectRunLinkToLocal(link: RealDefectRunLink): DefectRunLink {
  return {
    runId: link.testRunId,
    runRef: link.runRef,
    runTitle: link.runTitle,
    testRunCaseId: link.testRunCaseId,
    caseId: link.testCaseId,
    caseRef: link.caseRef,
    caseTitle: link.caseTitle,
    status: toExecStatus(link.status),
  }
}

/**
 * BUG-302: what a defect's Link execution offers, from the server: failed or blocked executions in the project's open
 * runs with no active link to this defect, newest first; `q` searches the case ref or title and the run ref.
 */
export async function fetchRealDefectLinkTargets(
  projectId: string,
  defectId: string,
  { q, limit }: { q?: string; limit?: number } = {},
): Promise<{ targets: DefectRunLink[]; hasMore: boolean }> {
  const params = new URLSearchParams()
  if (q?.trim()) params.set('q', q.trim())
  if (limit !== undefined) params.set('limit', String(limit))
  const query = params.toString()
  const data = await parseResponse<{ targets: RealDefectRunLink[]; hasMore: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/defects/${defectId}/link-targets${query ? `?${query}` : ''}`, {
      credentials: 'same-origin',
    }),
  )
  return { targets: data.targets.map(realDefectRunLinkToLocal), hasMore: data.hasMore }
}

export interface LinkDefectToCaseResult {
  testCaseId: string
  defectId: string
  created: boolean
}

export interface UpdateRealDefectBody {
  title?: string
  description?: string | null
  status?: RealDefectStatus
  severity?: DefectSeverity
  externalKey?: string | null
  externalUrl?: string | null
}

// ---------------------------------------------------------------------------
// Fetch functions — entities
// ---------------------------------------------------------------------------

export async function fetchRealDefects(projectId: string): Promise<RealDefect[]> {
  const data = await parseResponse<{ defects: RealDefect[]; hasMore: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/defects`, { credentials: 'same-origin' }),
  )
  return data.defects
}

export async function fetchRealDefectsPage(
  projectId: string,
  { limit, offset, q }: { limit: number; offset: number; /** BUG-370: server search by key, ref or title. */ q?: string },
): Promise<{ defects: RealDefect[]; hasMore: boolean }> {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  })
  if (q) params.set('q', q)
  return parseResponse<{ defects: RealDefect[]; hasMore: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/defects?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

/** BUG-370: ids per `?ids=` lookup, and lookups in flight at once. */
const LOOKUP_IDS_PER_REQUEST = 100
const LOOKUP_CONCURRENCY = 4

/**
 * BUG-370: the defects with these ids (key-less ones included), one GET per 100 ids, at most 4 at a time.
 * Ids the server doesn't return (deleted, another project) are simply absent.
 */
export async function fetchRealDefectsByIds(projectId: string, ids: string[]): Promise<RealDefect[]> {
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += LOOKUP_IDS_PER_REQUEST) chunks.push(ids.slice(i, i + LOOKUP_IDS_PER_REQUEST))
  const rows: RealDefect[] = []
  for (let i = 0; i < chunks.length; i += LOOKUP_CONCURRENCY) {
    const pages = await Promise.all(
      chunks.slice(i, i + LOOKUP_CONCURRENCY).map(async (chunk) =>
        parseResponse<{ defects: RealDefect[]; hasMore: boolean }>(
          await testlaneFetch(
            `/api/projects/${projectId}/defects?${new URLSearchParams({ ids: chunk.join(',') }).toString()}`,
            { credentials: 'same-origin' },
          ),
        ),
      ),
    )
    for (const page of pages) rows.push(...page.defects)
  }
  return rows
}

export async function linkRealDefectToCase(
  projectId: string,
  caseId: string,
  defectId: string,
): Promise<LinkDefectToCaseResult> {
  return parseResponse<LinkDefectToCaseResult>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}/defects`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defectId }),
    }),
  )
}

export async function unlinkRealDefectFromCase(
  projectId: string,
  caseId: string,
  defectId: string,
): Promise<LinkDefectToCaseResult> {
  return parseResponse<LinkDefectToCaseResult>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}/defects`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defectId }),
    }),
  )
}

export async function updateRealDefect(
  projectId: string,
  defectId: string,
  body: UpdateRealDefectBody,
): Promise<RealDefect> {
  return parseResponse<RealDefect>(
    await testlaneFetch(`/api/projects/${projectId}/defects/${defectId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

// ---------------------------------------------------------------------------
// Link an internal defect to a run-case execution. Reuses the external
// defect-link endpoint, additionally sending defectId (which promotes the link
// to an internal one). defectRef must be the defect's DEF-<n> key.
// ---------------------------------------------------------------------------

export async function linkRealDefectToRunCase(
  runId: string,
  runCaseId: string,
  input: { projectId: string; defectId: string; defectRef: string; defectUrl?: string },
): Promise<{ id: string }> {
  return parseResponse<{ id: string }>(
    await testlaneFetch(`/api/runs/${runId}/cases/${runCaseId}/defects`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: input.projectId,
        defectRef: input.defectRef,
        defectId: input.defectId,
        ...(input.defectUrl ? { defectUrl: input.defectUrl } : {}),
      }),
    }),
  )
}

// ---------------------------------------------------------------------------
// Status adapters (DB lowercase enum <-> frontend Capitalized DefectStatus)
// ---------------------------------------------------------------------------

const STATUS_TO_LOCAL: Record<RealDefectStatus, DefectStatus> = {
  open: 'Open',
  in_progress: 'In progress',
  resolved: 'Resolved',
  closed: 'Closed',
}

const STATUS_TO_REAL: Record<DefectStatus, RealDefectStatus> = {
  Open: 'open',
  'In progress': 'in_progress',
  Resolved: 'resolved',
  Closed: 'closed',
}

export function toLocalDefectStatus(status: RealDefectStatus): DefectStatus {
  return STATUS_TO_LOCAL[status] ?? 'Open'
}

export function toRealDefectStatus(status: DefectStatus | undefined): RealDefectStatus {
  return STATUS_TO_REAL[status ?? 'Open'] ?? 'open'
}

// ---------------------------------------------------------------------------
// Model adapters
// ---------------------------------------------------------------------------

/** Server DefectSummary -> frontend Defect. defectRef is used directly as
 * defectKey; status is Capitalized; source is always 'Local'. */
export function realDefectToLocal(d: RealDefect): Defect {
  return {
    id: d.id,
    defectKey: d.externalKey ?? d.defectRef,
    projectId: d.projectId,
    title: d.externalSummary ?? d.title,
    description: d.description ?? undefined,
    status: toLocalDefectStatus(d.status),
    severity: d.severity,
    source: d.source === 'jira' ? 'Jira' : 'Local',
    createdAt: d.createdAt,
    createdBy: d.createdBy,
    externalKey: d.externalKey ?? null,
    externalUrl: d.externalUrl ?? null,
    externalSummary: d.externalSummary ?? null,
    externalStatus: d.externalStatus ?? null,
    externalType: d.externalType ?? null,
    externalPriority: d.externalPriority ?? null,
    externalAssignee: d.externalAssignee ?? null,
    externalStatusCategory: d.externalStatusCategory ?? null,
    externalUpdatedAt: d.externalUpdatedAt ?? null,
    externalTypeLevel: d.externalTypeLevel ?? null,
    lastSyncedAt: d.lastSyncedAt ?? null,
    caseIds: d.caseIds ?? [],
    runLinks: d.runLinks?.map(realDefectRunLinkToLocal),
  }
}

