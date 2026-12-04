/**
 * audit-client.ts
 *
 * Real-backend audit log read for the Audit screen-wiring pass (mvp-backend).
 *
 * Unlike cases/plans, audit is wired as a *screen-level fetch* rather than
 * through FreshProvider's reducer-sync — a deliberate exception: it's a
 * read-only feed, nothing writes to it from the UI, and no other
 * screen/selector consumes it, so putting it in reducer state (+ localStorage
 * persistence + DemoState schema churn) would be all cost, no benefit.
 * The Audit Trail fetches through `useAuditTrail` for real projects; local
 * projects show an empty state.
 *
 * One adapter, `realAuditEntryToRow`: the Audit Trail tables' (NEW-12; the
 * admin org Audit Trail, WI-26) plain-text cells, never HTML. The older HTML
 * feed adapter, `realAuditEntryToEvent`, is gone (no caller was left).
 */

import { formatAuditTimestamp, formatAuditTimestampTitle } from '@/fresh/data/format-timestamp'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'
import {
  actionLabel,
  auditEntityParts,
  entityTypeLabel,
  type AuditRenderOptions,
  type RealAuditEntry,
} from './audit-labels'

// WI-219: the label code lives in `audit-labels.ts` (no runtime imports, so the export routes print the same text);
// everything this file exported before is re-exported, so no caller's import changes.
export {
  actionLabel,
  AUDIT_REF_FALLBACK,
  ENTITY_LABEL,
  entityTypeLabel,
  importSuffix,
  resultStatusLabel,
  type AuditEntityLabel,
  type AuditRenderOptions,
  type RealAuditEntry,
} from './audit-labels'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

/** NEW-12 — the server-side Audit Trail filters, as the API takes them (ISO dates). `org` is admin-only (WI-26). */
export interface AuditFilterParams {
  area?: 'cases' | 'runs' | 'plans' | 'users' | 'org'
  entityType?: string
  entityId?: string
  actorId?: string
  /** ISO timestamp, inclusive. */
  from?: string
  /** ISO timestamp, inclusive. */
  to?: string
  /** The admin and My history routes leave sign-in events out unless this is true; the project route ignores it. */
  includeSignIns?: boolean
}

function setAuditFilterParams(params: URLSearchParams, filters: AuditFilterParams = {}) {
  for (const key of ['area', 'entityType', 'entityId', 'actorId', 'from', 'to'] as const) {
    const value = filters[key]
    if (value) params.set(key, value)
  }
  if (filters.includeSignIns) params.set('includeSignIns', '1')
}

/** WI-115: one page of an audit list; `total` and `totalCapped` only when the page asked for them. */
export interface AuditPage {
  entries: RealAuditEntry[]
  /** The list's total (capped at 10,000), or null when the count ran out of time. */
  total?: number | null
  /** The total is the 10,000 cap. */
  totalCapped?: boolean
}

async function fetchAuditPage(path: string, params: URLSearchParams, includeTotal: boolean): Promise<AuditPage> {
  if (includeTotal) params.set('includeTotal', '1')
  return parseResponse<AuditPage>(await testlaneFetch(`${path}?${params.toString()}`, { credentials: 'same-origin' }))
}

function pageParams(limit: number, before?: string, beforeId?: string, filters?: AuditFilterParams): URLSearchParams {
  const params = new URLSearchParams({ limit: String(limit) })
  if (before) params.set('before', before)
  if (beforeId) params.set('beforeId', beforeId)
  setAuditFilterParams(params, filters)
  return params
}

/** AUDIT-08: `before` pages backward by createdAt so history beyond the first page is reachable. */
export async function fetchRealAuditLog(
  projectId: string,
  limit = 100,
  before?: string,
  beforeId?: string,
  filters?: AuditFilterParams,
  includeTotal = false,
): Promise<AuditPage> {
  return fetchAuditPage(`/api/projects/${projectId}/audit`, pageParams(limit, before, beforeId, filters), includeTotal)
}

/** SN-19: the signed-in user's own history across accessible projects. */
export async function fetchMyAuditLog(
  limit = 100,
  before?: string,
  beforeId?: string,
  filters?: AuditFilterParams,
  includeTotal = false,
): Promise<AuditPage> {
  return fetchAuditPage('/api/me/audit', pageParams(limit, before, beforeId, filters), includeTotal)
}

/** Org-wide audit for the Admin panel (global admin+); `projectId` narrows it to one project (WI-26). */
export async function fetchOrgAuditLog(
  limit = 100,
  before?: string,
  beforeId?: string,
  filters?: AuditFilterParams,
  projectId?: string,
  includeTotal = false,
): Promise<AuditPage> {
  const params = pageParams(limit, before, beforeId, filters)
  if (projectId) params.set('projectId', projectId)
  return fetchAuditPage('/api/admin/audit', params, includeTotal)
}

export interface AuditActorOption {
  id: string
  name: string
  isActive: boolean
}

/** NEW-12: the distinct actors in a project's Audit Trail (Actor picker source). */
export async function fetchAuditActors(projectId: string): Promise<AuditActorOption[]> {
  const data = await parseResponse<{ actors: AuditActorOption[] }>(
    await testlaneFetch(`/api/projects/${projectId}/audit/actors`, { credentials: 'same-origin' }),
  )
  return data.actors
}

/** WI-26: the distinct actors in the org's Audit Trail (the admin Actor picker). */
export async function fetchOrgAuditActors(): Promise<AuditActorOption[]> {
  const data = await parseResponse<{ actors: AuditActorOption[] }>(
    await testlaneFetch('/api/admin/audit/actors', { credentials: 'same-origin' }),
  )
  return data.actors
}

/**
 * NEW-12: server-built CSV of every row the filter matches (capped at 10,000).
 * `scope: 'mine'` reads the caller's own history; `scope: 'org'` the org Audit
 * Trail (WI-26), where `projectId`, if set, is the Project filter. Errors come back as JSON.
 */
export async function fetchAuditExportCsv(
  scope: 'project' | 'mine' | 'org',
  projectId: string | null,
  filters: AuditFilterParams = {},
): Promise<{ csv: string; truncated: boolean }> {
  const params = new URLSearchParams()
  setAuditFilterParams(params, filters)
  if (scope === 'org' && projectId) params.set('projectId', projectId)
  const query = params.toString()
  const path =
    scope === 'mine' ? '/api/me/audit/export' : scope === 'org' ? '/api/admin/audit/export' : `/api/projects/${projectId}/audit/export`
  const res = await testlaneFetch(`${path}${query ? `?${query}` : ''}`, { credentials: 'same-origin' })
  if (!res.ok) {
    await parseResponse<never>(res)
  }
  const text = await res.text()
  return {
    // Response.text() already drops the server's UTF-8 BOM (it is there for direct downloads).
    csv: text.replace(/^\uFEFF/, ''),
    truncated: res.headers.get('X-Testlane-Audit-Truncated') === '1',
  }
}

/**
 * WI-219: the Audit Trail PDF, as print HTML from the same route (`format=pdf`), for every row the filter matches up
 * to the organisation's PDF export row limit. `label` is the filter line the screen shows. Errors come back as JSON;
 * `truncated` is true when more rows matched than the PDF holds.
 */
export async function fetchAuditExportPrint(
  scope: 'project' | 'mine' | 'org',
  projectId: string | null,
  filters: AuditFilterParams = {},
  label?: string,
): Promise<{ html: string; truncated: boolean }> {
  const params = new URLSearchParams()
  setAuditFilterParams(params, filters)
  if (scope === 'org' && projectId) params.set('projectId', projectId)
  params.set('format', 'pdf')
  if (label) params.set('label', label.slice(0, 300))
  const path =
    scope === 'mine' ? '/api/me/audit/export' : scope === 'org' ? '/api/admin/audit/export' : `/api/projects/${projectId}/audit/export`
  const res = await testlaneFetch(`${path}?${params.toString()}`, { credentials: 'same-origin' })
  if (!res.ok) {
    await parseResponse<never>(res)
  }
  return { html: await res.text(), truncated: res.headers.get('X-Testlane-Audit-Truncated') === '1' }
}

// ---------------------------------------------------------------------------
// Display adapter
// ---------------------------------------------------------------------------

function isDeletedAction(action: string): boolean {
  // An attachment row sits on its owner, which a removed attachment leaves in place (WI-92).
  if (action === 'attachment.deleted') return false
  return action.endsWith('.recycled') || action.endsWith('.purged') || action.endsWith('.deleted')
}

function entityHref(entry: RealAuditEntry, ref: string, options?: AuditRenderOptions): string | null {
  if (!options?.projectKey || isDeletedAction(entry.action)) return null
  const known = options.labelsByEntity?.[entry.entityType]?.[entry.entityId]?.href
  if (known) return known
  const key = options.projectKey
  if (entry.entityType === 'test_case') return `/${key}/testcases/tc/${encodeURIComponent(ref.replace(/^TC-/i, ''))}`
  if (entry.entityType === 'test_plan') return `/${key}/plans/tp/${encodeURIComponent(ref.replace(/^TP-/i, ''))}`
  if (entry.entityType === 'test_run') return `/${key}/testruns/tr/${encodeURIComponent(ref)}`
  if (entry.entityType === 'requirement') return `/${key}/requirements?id=${encodeURIComponent(entry.entityId)}`
  if (entry.entityType === 'defect') return `/${key}/defects?id=${encodeURIComponent(entry.entityId)}`
  return null
}

// ---------------------------------------------------------------------------
// Table adapter (NEW-12): plain text, no HTML
// ---------------------------------------------------------------------------

export interface AuditTableRow {
  id: string
  /** Absolute UTC, `YYYY-MM-DD HH:MM:SS UTC`. */
  when: string
  /** Relative time, for the cell's title only. */
  whenTitle: string
  actor: { name: string; inactive: boolean; system: boolean }
  actionLabel: string
  entityTypeLabel: string
  entityRef: string
  /** The entity's title when it differs from the ref. */
  entityTitle: string | null
  entityHref: string | null
  entityType: string
  entityId: string
  projectId: string | null
  /** The row's project key (WI-26; the admin Project column); null for org rows. */
  projectKey: string | null
  raw: RealAuditEntry
}

/** One audit row as the Audit Trail table's plain-text cells. */
export function realAuditEntryToRow(entry: RealAuditEntry, options?: AuditRenderOptions): AuditTableRow {
  const system = entry.actorId == null
  const actor = {
    name: system ? 'System' : (entry.actorName ?? 'Unknown user'),
    inactive: !system && entry.actorIsActive === false,
    system,
  }
  const { ref: entityRef, title: entityTitle, resolved } = auditEntityParts(entry, options)
  // No link from the fallback text (BUG-576): it would point at a run, plan or case named "this item".
  const href = resolved?.linkable ? entityHref(entry, resolved.ref, options) : null
  return {
    id: entry.id,
    when: formatAuditTimestamp(entry.createdAt),
    whenTitle: formatAuditTimestampTitle(entry.createdAt),
    actor,
    actionLabel: actionLabel(entry),
    entityTypeLabel: entityTypeLabel(entry.entityType),
    entityRef,
    entityTitle,
    entityHref: href,
    entityType: entry.entityType,
    entityId: entry.entityId,
    projectId: entry.projectId,
    projectKey: entry.projectKey ?? null,
    raw: entry,
  }
}

