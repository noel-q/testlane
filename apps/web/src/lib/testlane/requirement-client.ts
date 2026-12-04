/**
 * requirement-client.ts
 *
 * Real-backend requirement CRUD + case<->requirement linking for the
 * Requirements/Cases screen-wiring (new-tables candidate, Phase D). Mirrors
 * case-client.ts: nested /api/projects/[projectId]/... routes, real NextAuth
 * session cookie auth (resolveSessionActor server-side) — no x-testlane-user-id
 * header.
 *
 * Adapters owned here (same split as case-client):
 *   - status: the DB enum is lowercase ('draft'…); the fresh app's Requirement
 *     model uses a Capitalized RequirementStatus ('Draft'…). Converted both ways.
 *   - requirementKey: the server's requirementRef ('REQ-1', unpadded) is used
 *     directly as the frontend requirementKey — same convention as caseRef→caseKey
 *     (the DB ref wins; the local zero-padded 'REQ-00001' is only an optimistic
 *     temp key that gets reconciled away).
 *   - source: always 'Local' (the frontend Requirement model's only value — the
 *     backend has no external-requirement concept).
 */

import type { Requirement, RequirementStatus } from '@/fresh/data/demo-model'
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

// ---------------------------------------------------------------------------
// Server DTO shapes (JSON-serialised RequirementSummary from
// packages/db/services/RequirementService.ts — Dates arrive as ISO strings)
// ---------------------------------------------------------------------------

export type RealRequirementStatus = 'draft' | 'approved' | 'implemented' | 'obsolete'

export type RealRequirementSource = 'local' | 'jira'

export interface RealRequirement {
  id: string
  requirementRef: string
  projectId: string
  title: string
  description: string | null
  status: RealRequirementStatus
  source: RealRequirementSource
  externalKey: string | null
  externalUrl: string | null
  externalSummary: string | null
  externalStatus: string | null
  externalType?: string | null
  externalPriority?: string | null
  externalAssignee?: string | null
  /** WI-154: Jira's status category key (`new`, `indeterminate`, `done`); null for rows not loaded from Jira. */
  /** BUG-387: when the issue last changed in Jira, live from the last list load; never stored. */
  externalUpdatedAt?: string | null
  externalStatusCategory?: string | null
  /** WI-154: Jira's issue type hierarchy level (−1 sub-task, 0 standard, 1+ epic). */
  externalTypeLevel?: number | null
  lastSyncedAt: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export interface UpdateRealRequirementBody {
  title?: string
  description?: string | null
  status?: RealRequirementStatus
}

export interface LinkRequirementResult {
  testCaseId: string
  requirementId: string
  created: boolean
}

// ---------------------------------------------------------------------------
// Fetch functions
// ---------------------------------------------------------------------------

export async function fetchRealRequirements(projectId: string): Promise<RealRequirement[]> {
  const data = await parseResponse<{ requirements: RealRequirement[]; hasMore: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/requirements`, { credentials: 'same-origin' }),
  )
  return data.requirements
}

export async function fetchRealRequirementsPage(
  projectId: string,
  { limit, offset }: { limit: number; offset: number },
): Promise<{ requirements: RealRequirement[]; hasMore: boolean }> {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  })
  return parseResponse<{ requirements: RealRequirement[]; hasMore: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/requirements?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

/** BUG-370: ids per `?ids=` lookup, and lookups in flight at once. */
const LOOKUP_IDS_PER_REQUEST = 100
const LOOKUP_CONCURRENCY = 4

/**
 * BUG-370: the requirements with these ids (key-less ones included), one GET per 100 ids, at most 4 at a time.
 * Ids the server doesn't return (deleted, another project) are simply absent.
 */
export async function fetchRealRequirementsByIds(
  projectId: string,
  ids: string[],
): Promise<RealRequirement[]> {
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += LOOKUP_IDS_PER_REQUEST) chunks.push(ids.slice(i, i + LOOKUP_IDS_PER_REQUEST))
  const rows: RealRequirement[] = []
  for (let i = 0; i < chunks.length; i += LOOKUP_CONCURRENCY) {
    const pages = await Promise.all(
      chunks.slice(i, i + LOOKUP_CONCURRENCY).map(async (chunk) =>
        parseResponse<{ requirements: RealRequirement[]; hasMore: boolean }>(
          await testlaneFetch(
            `/api/projects/${projectId}/requirements?${new URLSearchParams({ ids: chunk.join(',') }).toString()}`,
            { credentials: 'same-origin' },
          ),
        ),
      ),
    )
    for (const page of pages) rows.push(...page.requirements)
  }
  return rows
}

export async function updateRealRequirement(
  projectId: string,
  requirementId: string,
  body: UpdateRealRequirementBody,
): Promise<RealRequirement> {
  return parseResponse<RealRequirement>(
    await testlaneFetch(`/api/projects/${projectId}/requirements/${requirementId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** N-BUG-18: a requirement's linked-case count and results, counted on the server. */
export interface RealRequirementCoverage {
  linkedCaseCount: number
  passed: number
  failed: number
  blocked: number
  notRun: number
}

export async function fetchRealRequirementCoverage(
  projectId: string,
  requirementId: string,
): Promise<RealRequirementCoverage> {
  return parseResponse<RealRequirementCoverage>(
    await testlaneFetch(`/api/projects/${projectId}/requirements/${requirementId}/coverage`, {
      credentials: 'same-origin',
    }),
  )
}

export async function linkRealRequirementToCase(
  projectId: string,
  caseId: string,
  requirementId: string,
): Promise<LinkRequirementResult> {
  return parseResponse<LinkRequirementResult>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}/requirements`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requirementId }),
    }),
  )
}

export async function unlinkRealRequirementFromCase(
  projectId: string,
  caseId: string,
  requirementId: string,
): Promise<LinkRequirementResult> {
  return parseResponse<LinkRequirementResult>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}/requirements`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requirementId }),
    }),
  )
}

// ---------------------------------------------------------------------------
// Status adapters (DB lowercase enum <-> frontend Capitalized RequirementStatus)
// ---------------------------------------------------------------------------

const STATUS_TO_LOCAL: Record<RealRequirementStatus, RequirementStatus> = {
  draft: 'Draft',
  approved: 'Approved',
  implemented: 'Implemented',
  obsolete: 'Obsolete',
}

const STATUS_TO_REAL: Record<RequirementStatus, RealRequirementStatus> = {
  Draft: 'draft',
  Approved: 'approved',
  Implemented: 'implemented',
  Obsolete: 'obsolete',
}

export function toLocalRequirementStatus(status: RealRequirementStatus): RequirementStatus {
  return STATUS_TO_LOCAL[status] ?? 'Draft'
}

export function toRealRequirementStatus(status: RequirementStatus | undefined): RealRequirementStatus {
  return STATUS_TO_REAL[status ?? 'Draft'] ?? 'draft'
}

// ---------------------------------------------------------------------------
// Model adapters
// ---------------------------------------------------------------------------

/** Server RequirementSummary -> frontend Requirement. requirementRef is used
 * directly as requirementKey; status is Capitalized; source is always 'Local'. */
export function realRequirementToLocal(r: RealRequirement): Requirement {
  return {
    id: r.id,
    requirementKey: r.externalKey ?? r.requirementRef,
    projectId: r.projectId,
    title: r.externalSummary ?? r.title,
    description: r.description ?? undefined,
    status: toLocalRequirementStatus(r.status),
    source: r.source === 'jira' ? 'Jira' : 'Local',
    externalKey: r.externalKey,
    externalUrl: r.externalUrl,
    externalSummary: r.externalSummary,
    externalStatus: r.externalStatus,
    externalType: r.externalType,
    externalPriority: r.externalPriority,
    externalAssignee: r.externalAssignee,
    externalStatusCategory: r.externalStatusCategory ?? null,
    externalUpdatedAt: r.externalUpdatedAt ?? null,
    externalTypeLevel: r.externalTypeLevel ?? null,
    lastSyncedAt: r.lastSyncedAt,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
  }
}

