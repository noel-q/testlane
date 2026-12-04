/**
 * case-client.ts
 *
 * Real-backend test case + folder CRUD for the Cases screen-wiring pass
 * (mvp-backend). Mirrors project-client.ts's pattern: nested
 * /api/projects/[projectId]/{cases,folders}/* routes, real NextAuth session
 * cookie auth (resolveSessionActor server-side) — no x-testlane-user-id header.
 *
 * This file also owns the frontend<->backend model adapters the Phase 2
 * screen-wiring note in internal notes called out:
 *
 *   - priority/type casing: DB enums are lowercase ('critical', 'functional');
 *     the fresh app's Case model uses Capitalized strings ('Critical',
 *     'Functional'). Converted both directions here.
 *   - owner: assigneeId <-> assignedTo (users.id ULID), both directions, never
 *     matched by name (WI-72: two members can share a display name). The
 *     display name (assignee <- assignedToName) is read-only, for the list,
 *     filters and display.
 *   - caseKey: the server's caseRef ('TC-1005', unpadded) is used directly as
 *     the frontend caseKey — deliberately NOT reformatted to the local
 *     prototype's zero-padded 'TC-00001' convention (see TestCaseService.ts's
 *     file header for why the DB convention wins).
 *   - temp local ids: the fresh app's optimistic creates use newId() ids like
 *     'case-1720000000-1', which fail the API's 26-char ULID validation.
 *     isRealId() lets callers (FreshProvider) detect and strip/remap them
 *     before a request goes out. Step ids that aren't ULIDs are silently
 *     omitted from write bodies (the server generates fresh ULIDs for them).
 */

import type { Case, CaseStep, CaseTemplate, CaseVersion, Folder } from '@/fresh/data/demo-model'
import { LEGACY_TO_PRIORITY, PRIORITY_TO_LEGACY, type CasePriority, type Priority } from '@/fresh/data/demo-model'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { BulkCasesSet, CaseBulkActionScope, CaseBulkScope } from '@/lib/api/schemas'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'
import { isQueuedBulkJob, type QueuedBulkJob } from './bulk-job-client'

export type { CaseBulkActionScope, CaseBulkScope }

export type BulkCaseAction = 'archive' | 'unarchive' | 'assign' | 'move' | 'recycle' | 'copy' | 'restore_recycled' | 'set_fields'

/** Cases a bulk action leaves alone, by reason (BUG-166). */
export interface BulkCasesSkipped {
  reason: string
  count: number
  sampleCaseRefs: string[]
}

export interface BulkCasesPreview {
  count: number
  /** set_fields (WI-136): selected cases already holding the value. */
  unchanged?: number
  skipped: BulkCasesSkipped[]
  /** SN-17 folder move to another project: cases it leaves in this project, Unfiled. */
  archivedLeftBehind?: number
  recycledLeftBehind?: number
}

/** SN-17: what a copy or move to another project (or a folder copy) dropped, cleared and carried. */
export interface CaseTransferSummary {
  targetProjectId: string
  fieldValuesDropped: number
  fieldsDropped: number
  assigneesCleared: number
  attachments: number
  folders: number
  topFolderId?: string
  unfiledLeftBehind?: number
}

export function isArchivedBulkScope(scope: CaseBulkActionScope | null | undefined): scope is { archived: true } {
  return typeof scope === 'object' && scope !== null && 'archived' in scope
}

/** Library (active-case) scopes: not the Archive or case-recycle-bin scope. */
export function isLibraryBulkScope(scope: CaseBulkActionScope | null | undefined): scope is CaseBulkScope {
  return scope != null && !(typeof scope === 'object' && ('archived' in scope || 'recycleBin' in scope))
}

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

// ---------------------------------------------------------------------------
// Server DTO shapes (JSON-serialised CaseDetail / FolderSummary from
// packages/db/services/TestCaseService.ts — Dates arrive as ISO strings)
// ---------------------------------------------------------------------------

export type RealCasePriority = 'critical' | 'high' | 'medium' | 'low'
export type RealCaseType = 'functional' | 'smoke' | 'regression' | 'integration' | 'security'

export interface RealFolder {
  id: string
  projectId: string
  parentId: string | null
  name: string
  description: string | null
  position: number
  caseCount?: number
}

export interface RealCaseStep {
  id: string
  position: number
  action: string
  expectedResult: string | null
}

/**
 * A comment on a case definition (new-tables candidate, Phase C — JSON-
 * serialised CaseCommentIO from TestCaseService.ts; createdAt is an ISO string).
 * testCaseStepId null => general/case-level comment; non-null => step comment.
 */
export interface RealCaseComment {
  id: string
  testCaseStepId: string | null
  authorId: string | null
  authorName: string | null
  body: string
  createdAt: string
}

export interface RealCase {
  id: string
  caseRef: string
  projectId: string
  folderId: string | null
  title: string
  priority: RealCasePriority
  type: RealCaseType
  assignedTo: string | null
  assignedToName: string | null
  isArchived: boolean
  recycledAt?: string | null
  position: number
  stepCount: number
  createdAt: string
  updatedAt: string
  lastResult?: 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'
  lastExecutedAt?: string | null
  preconditions: string | null
  description: string | null
  /** WI-135: absent only from a server older than migration 0074; read it as 'steps'. */
  template?: CaseTemplate
  stepsText?: string | null
  expectedResultText?: string | null
  automationStatus: 'manual' | 'automated' | 'semi_automated'
  tags: string[]
  createdBy: string | null
  /** WI-94: the creator's name and whether they're active (an imported author may be deactivated). */
  createdByName?: string | null
  createdByIsActive?: boolean | null
  steps: RealCaseStep[]
  comments: RealCaseComment[]
  /** Linked requirement ids (new-tables candidate, Phase D). */
  requirementIds: string[]
  /** Design-time linked defect ids (NEW-17). */
  defectIds: string[]
  /** WI-46: only on a PATCH response whose body carried customFieldValues (the saved values). */
  customFieldValues?: Record<string, string | boolean | string[]>
}

export interface CreateRealCaseBody {
  folderId?: string | null
  title: string
  priority?: RealCasePriority
  type?: RealCaseType
  preconditions?: string
  description?: string
  tags?: string[]
  assignedTo?: string | null
  steps?: Array<{ id?: string; action: string; expectedResult?: string | null }>
  template?: CaseTemplate
  stepsText?: string | null
  expectedResultText?: string | null
  customFieldValues?: Record<string, string | boolean | string[]>
  creationSource?: 'quick_create' | 'duplicate' | 'copy' | 'import'
}

export interface UpdateRealCaseBody {
  folderId?: string | null
  title?: string
  priority?: RealCasePriority
  type?: RealCaseType
  preconditions?: string | null
  description?: string | null
  tags?: string[]
  assignedTo?: string | null
  isArchived?: boolean
  steps?: Array<{ id?: string; action: string; expectedResult?: string | null }>
  template?: CaseTemplate
  stepsText?: string | null
  expectedResultText?: string | null
  /** WI-46: written in the same transaction as the rest of the PATCH. */
  customFieldValues?: Record<string, string | boolean | string[]>
}

export interface ImportCaseRow {
  title: string
  folder?: string
  preconditions?: string
  /** WI-146: the Description cell. */
  description?: string
  /** WI-146: the Tags cell, tags separated by `;`. */
  tags?: string
  steps?: string
  expectedResult?: string
  /** WI-135: the Template cell (Steps / Text); without one the server decides (`[N]` markers → Steps). */
  template?: string
  priority?: string
  type?: string
  customFieldValues?: Record<string, string>
  externalId?: string
  assignedTo?: string
  automationStatus?: string
}

export interface ImportNewCustomField {
  mappingKey: string
  name: string
  type:
    | 'Text'
    | 'Multi-Line Text'
    | 'Number (integer)'
    | 'Number (float)'
    | 'URL'
    | 'Boolean'
    | 'Multi-Select'
    | 'Date'
    | 'Date & Time'
    | 'Duration'
  required: boolean
  values?: string[]
  asDropdown?: boolean
}

export interface ImportCasesResult {
  created: number
  foldersCreated: string[]
  errors: Array<{
    row: number
    message: string
    title?: string
    folder?: string
    externalId?: string
  }>
  fallbackRowCount?: number
  totalSteps?: number
  /** Every error the import hit; `errors` holds at most the first 1,000 (BUG-196). */
  errorCount?: number
  /** A Testiny re-import (WI-141): cases the earlier import had made, updated in place. */
  updated?: number
  /** A Testiny import (WI-141): its warnings, which are rows in `errors` too. Absent for a CSV import. */
  warningCount?: number
  /** A Testiny import that brought edit history (WI-174): the case versions it wrote. */
  historyVersions?: number
  /** A Testiny import that brought test plans (WI-187): how many (BUG-566). Absent for a CSV import. */
  plansImported?: number
  /** A Testiny import that brought milestones (WI-187): how many (BUG-566). Absent for a CSV import. */
  milestonesImported?: number
}

export interface ImportSession {
  importId: string
  expectedBatchCount?: number
  migrationMode?: boolean
}

export interface RealCaseVersion {
  id: string
  caseId: string
  versionNo: number
  snapshot?: {
    title: string
    summary?: string | null
    description?: string | null
    preconditions?: string | null
    priority: string
    type: string
    assignee?: string | null
    assignedTo?: string | null
    tags?: string[]
    steps?: Array<{
      id?: string
      action: string
      expected?: string
      expectedResult?: string | null
    }>
    template?: CaseTemplate
    stepsText?: string | null
    expectedResultText?: string | null
  }
  changes: Array<{ field: string; from: string; to: string }>
  createdBy: string | null
  createdByName: string | null
  createdAt: string
}

// ---------------------------------------------------------------------------
// Fetch functions
// ---------------------------------------------------------------------------

/**
 * WI-127: a folder as the app's list holds it: `GET …/folders?view=tree` sends `{ id, parentId, name, caseCount }`
 * and the project id is filled in here. The full row (`RealFolder`) is what create, rename and restore return.
 */
export type RealFolderListItem = Pick<RealFolder, 'id' | 'projectId' | 'parentId' | 'name' | 'caseCount'>

export async function fetchRealFolders(projectId: string): Promise<{
  folders: RealFolderListItem[]
  unfiledCount: number
  totalCount: number
}> {
  const data = await parseResponse<{
    folders: Array<Omit<RealFolderListItem, 'projectId'>>
    unfiledCount?: number
    totalCount?: number
  }>(
    await testlaneFetch(`/api/projects/${projectId}/folders?view=tree`, { credentials: 'same-origin' }),
  )
  const unfiledCount = data.unfiledCount ?? 0
  const totalCount =
    data.totalCount ??
    data.folders.reduce((sum, folder) => sum + (folder.parentId ? 0 : (folder.caseCount ?? 0)), 0) +
      unfiledCount
  return { folders: data.folders.map((folder) => ({ ...folder, projectId })), unfiledCount, totalCount }
}

/**
 * WI-127: every live folder's subtree case count, for the refresh after a case or folder change
 * (`GET …/folders?view=counts`): no folder rows.
 */
export async function fetchRealFolderCounts(projectId: string): Promise<{
  counts: Record<string, number>
  unfiledCount: number
  totalCount: number
}> {
  const data = await parseResponse<{ counts: Record<string, number>; unfiledCount: number; totalCount: number }>(
    await testlaneFetch(`/api/projects/${projectId}/folders?view=counts`, { credentials: 'same-origin' }),
  )
  return { counts: data.counts ?? {}, unfiledCount: data.unfiledCount ?? 0, totalCount: data.totalCount ?? 0 }
}

/** Archived cases are INCLUDED since the D-bulk port (task 07): the local
 * model now keeps them (Case.archivedAt, Archived pseudo-view) instead of
 * dropping them. Local deleteCase() still removes from state — the server
 * archives, so "deleted" cases reappear in the Archived view after reload
 * (documented behaviour: the server never hard-deletes). */
/** large-project-pickers task-01: one slim row of the case picker. */
export interface PickerCaseRow {
  id: string
  caseRef: string
  title: string
  folderId: string | null
  priority: string
}

/**
 * One page of a folder's direct cases (`folderId`, `__unfiled__`) or of a search (`q`, optionally within a
 * folder's subtree), without `excludeRunId`'s cases. Server paged; never more than `limit` (max 250) rows.
 */
export async function fetchPickerCases(
  projectId: string,
  opts: { folderId?: string; q?: string; excludeRunId?: string; limit?: number; offset?: number },
): Promise<{ rows: PickerCaseRow[]; total: number; hasMore: boolean }> {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(opts)) {
    if (value !== undefined && value !== '') params.set(key, String(value))
  }
  return parseResponse(
    await testlaneFetch(`/api/projects/${projectId}/cases/picker?${params.toString()}`, { credentials: 'same-origin' }),
  )
}

/**
 * Slim rows for up to 250 case ids, in the order given; ids that aren't an active case of the project are left
 * out (plan-tree-picker task-01). An empty list answers `[]` without a request.
 */
export async function fetchPickerCasesByIds(projectId: string, ids: string[]): Promise<PickerCaseRow[]> {
  if (ids.length === 0) return []
  const data = await parseResponse<{ rows: PickerCaseRow[] }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/picker/by-ids`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    }),
  )
  return data.rows
}

/** Every folder's `direct` and `subtree` count of active cases, plus Unfiled and the total; without a run's cases. */
export async function fetchPickerCounts(
  projectId: string,
  excludeRunId?: string,
): Promise<{ folders: Array<{ id: string; direct: number; subtree: number }>; unfiled: number; total: number }> {
  const query = excludeRunId ? `?excludeRunId=${encodeURIComponent(excludeRunId)}` : ''
  return parseResponse(
    await testlaneFetch(`/api/projects/${projectId}/cases/picker/counts${query}`, { credentials: 'same-origin' }),
  )
}

export async function fetchRealCases(projectId: string): Promise<RealCase[]> {
  const data = await parseResponse<{ cases: RealCase[] }>(
    await testlaneFetch(`/api/projects/${projectId}/cases?includeArchived=true`, { credentials: 'same-origin' }),
  )
  return data.cases
}

export async function fetchRealCasesPage(
  projectId: string,
  {
    limit,
    offset,
    folderId,
    includeArchived = true,
    conditions,
    keyword,
    statusChip,
    missingRequiredFields,
    linkedToRequirement,
    notLinkedToRequirement,
    sortBy,
    sortDir,
  }: {
    limit: number
    offset: number
    folderId?: string | null
    includeArchived?: boolean
    conditions?: string
    keyword?: string
    statusChip?: string
    missingRequiredFields?: boolean
    linkedToRequirement?: string
    notLinkedToRequirement?: string
    sortBy?: 'title' | 'priority' | 'updatedAt'
    sortDir?: 'asc' | 'desc'
  },
): Promise<{ cases: RealCase[]; hasMore: boolean; total?: number }> {
  const params = new URLSearchParams({
    includeArchived: includeArchived ? 'true' : 'false',
    limit: String(limit),
    offset: String(offset),
  })
  if (folderId) params.set('folderId', folderId)
  if (conditions) params.set('conditions', conditions)
  if (keyword) params.set('keyword', keyword)
  if (statusChip && statusChip !== 'all') params.set('statusChip', statusChip)
  if (missingRequiredFields) params.set('missingRequiredFields', 'true')
  if (linkedToRequirement) params.set('linkedToRequirement', linkedToRequirement)
  if (notLinkedToRequirement) params.set('notLinkedToRequirement', notLinkedToRequirement)
  if (sortBy) params.set('sortBy', sortBy)
  if (sortDir) params.set('sortDir', sortDir)
  return parseResponse<{ cases: RealCase[]; hasMore: boolean; total?: number }>(
    await testlaneFetch(`/api/projects/${projectId}/cases?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

export async function fetchRealCase(projectId: string, caseId: string): Promise<RealCase> {
  return parseResponse<RealCase>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}`, {
      credentials: 'same-origin',
    }),
  )
}

export async function createRealCase(projectId: string, body: CreateRealCaseBody): Promise<RealCase> {
  return parseResponse<RealCase>(
    await testlaneFetch(`/api/projects/${projectId}/cases`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function importRealCases(
  projectId: string,
  rows: ImportCaseRow[],
  newCustomFields: ImportNewCustomField[] = [],
): Promise<ImportCasesResult> {
  return parseResponse<ImportCasesResult>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows, newCustomFields }),
    }),
  )
}

export async function createImportSession(
  projectId: string,
  newCustomFields: ImportNewCustomField[] = [],
  expectedBatchCount?: number,
  options?: {
    migrationMode?: boolean
    splitMarkedSteps?: boolean
    testinyCsvLayout?: boolean
    reservedMaxId?: number
    optionAdditions?: Array<{ fieldId: string; values: string[] }>
  },
): Promise<ImportSession> {
  return parseResponse<ImportSession>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/session`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        newCustomFields,
        ...(expectedBatchCount != null ? { expectedBatchCount } : {}),
        ...(options?.migrationMode ? { migrationMode: true } : {}),
        ...(options?.splitMarkedSteps === false ? { splitMarkedSteps: false } : {}),
        ...(options?.testinyCsvLayout ? { testinyCsvLayout: true } : {}),
        ...(options?.reservedMaxId != null ? { reservedMaxId: options.reservedMaxId } : {}),
        ...(options?.optionAdditions && options.optionAdditions.length > 0
          ? { optionAdditions: options.optionAdditions }
          : {}),
      }),
    }),
  )
}

/** WI-149: one staged column's answer from `POST …/cases/import/field-matches` (`previewImportFields`). */
export interface ImportFieldMatch {
  mappingKey: string
  outcome: 'on_project' | 'org_field' | 'type_mismatch' | 'create'
  fieldId?: string
  name?: string
  type?: ImportNewCustomField['type']
  asDropdown?: boolean
  options?: string[]
  required?: boolean
  /** Other projects the field is assigned to (a count only). */
  otherProjectCount?: number
}

/** WI-149: which existing field each staged "Create new custom field…" column will use. Read-only. */
export async function fetchImportFieldMatches(
  projectId: string,
  fields: Array<Pick<ImportNewCustomField, 'mappingKey' | 'name' | 'type' | 'asDropdown'>>,
): Promise<ImportFieldMatch[]> {
  const data = await parseResponse<{ matches: ImportFieldMatch[] }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/field-matches`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    }),
  )
  return data.matches
}

/** WI-146: an organisation field named like one of the CSV's headers (never which projects it is on). */
export interface ImportOrgFieldByName {
  fieldId: string
  name: string
  type: ImportNewCustomField['type']
  asDropdown: boolean
  options: string[]
}

/**
 * WI-146: the organisation's fields named like the CSV's headers, for every importer (the org's own field list is for
 * admins only). Read-only.
 */
export async function fetchImportOrgFieldsByName(
  projectId: string,
  headers: string[],
): Promise<ImportOrgFieldByName[]> {
  const data = await parseResponse<{ orgFields: ImportOrgFieldByName[] }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/field-matches`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ headers: headers.slice(0, 500) }),
    }),
  )
  return data.orgFields
}

export async function applyImportBatch(
  projectId: string,
  importId: string,
  batchIndex: number,
  rows: ImportCaseRow[],
): Promise<ImportCasesResult> {
  return parseResponse<ImportCasesResult>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/batch`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ importId, batchIndex, rows }),
    }),
  )
}

export async function finaliseImportSession(
  projectId: string,
  importId: string,
): Promise<ImportCasesResult> {
  return parseResponse<ImportCasesResult>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/finalise`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ importId }),
    }),
  )
}

export async function startImportJob(
  projectId: string,
  importId: string,
  totalRows: number,
  estimatedBatches: number,
): Promise<{ jobId: string; status: 'queued' }> {
  return parseResponse<{ jobId: string; status: 'queued' }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/job`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ importId, totalRows, estimatedBatches }),
    }),
  )
}

export async function stageImportChunk(
  projectId: string,
  jobId: string,
  chunkIndex: number,
  rows: ImportCaseRow[],
): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/chunks`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, chunkIndex, rows }),
    }),
  )
}

export async function markImportJobReady(
  projectId: string,
  jobId: string,
): Promise<{ jobId: string; status: string; ready: boolean }> {
  return parseResponse<{ jobId: string; status: string; ready: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/ready`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId }),
    }),
  )
}

export async function rollbackImportSession(
  projectId: string,
  importId: string,
  scope: 'cases' | 'cases_and_folders',
): Promise<{ jobId: string; status: 'queued'; caseCount: number }> {
  return parseResponse<{ jobId: string; status: 'queued'; caseCount: number }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/import/rollback`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ importId, scope }),
    }),
  )
}

export async function updateRealCase(
  projectId: string,
  caseId: string,
  body: UpdateRealCaseBody,
): Promise<RealCase> {
  return parseResponse<RealCase>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** Server-side this recycles (is_archived = true + recycledAt) rather than
 * hard-deleting — see TestCaseService.ts. Distinct from the older Archive
 * feature (bulkUpdateCases). The local reducer still removes the case from state. */
export async function archiveRealCase(projectId: string, caseId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

/** WI-163: `movedToNoFolder` when the case's folder is in the folder recycle bin, so it came back to No folder. */
export async function restoreRealCase(projectId: string, caseId: string): Promise<{ movedToNoFolder: boolean }> {
  const result = await parseResponse<{ ok: boolean; movedToNoFolder?: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}/restore`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
  return { movedToNoFolder: result?.movedToNoFolder === true }
}

export interface RecycleBinListItem {
  entityType: 'folder' | 'test_case' | 'test_run' | 'test_plan'
  entityId: string
  projectId: string
  name: string
  recycledAt: string
  recycledBy: string | null
  cascadedFolderCount?: number
  unfiledCaseCount?: number
  /** Folder rows (WI-163): cases deleted with the folder. */
  recycledCaseCount?: number
}

export async function fetchRealRecycleBin(projectId: string): Promise<RecycleBinListItem[]> {
  return parseResponse<RecycleBinListItem[]>(
    await testlaneFetch(`/api/projects/${projectId}/recycle-bin`, {
      credentials: 'same-origin',
    }),
  )
}

/** WI-21: one page of the case recycle bin, newest first, with the bin's total. */
export async function fetchRealCaseRecycleBinPage(
  projectId: string,
  options: { page: number; limit: number; q?: string },
): Promise<{ rows: RecycleBinListItem[]; total: number }> {
  const params = new URLSearchParams({ page: String(options.page), limit: String(options.limit) })
  if (options.q?.trim()) params.set('q', options.q.trim())
  return parseResponse<{ rows: RecycleBinListItem[]; total: number }>(
    await testlaneFetch(`/api/projects/${projectId}/recycle-bin/cases?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

/** G7: whether a case or run purge deletes for real here (ALLOW_TRUE_PURGE), for the confirmation's wording. */
export async function fetchPurgeMode(projectId: string): Promise<{ trueDelete: boolean }> {
  return parseResponse<{ trueDelete: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/recycle-bin/purge`, { credentials: 'same-origin' }),
  )
}

export async function purgeRealRecycleBinItem(
  projectId: string,
  entityType: RecycleBinListItem['entityType'],
  entityId: string,
): Promise<{
  entityType: RecycleBinListItem['entityType']
  purgedCount: number
  deleted: boolean
  /** G7 (D-a): a large run is deleted by this background job (202). */
  jobId?: string
}> {
  return parseResponse(
    await testlaneFetch(`/api/projects/${projectId}/recycle-bin/purge`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entityType, entityId }),
    }),
  )
}

export const RECYCLE_BIN_BULK_MAX_IDS = 1000
/** G7: purge requests carry at most 100 ids, so a run purge's deletes finish inside one request. */
export const RECYCLE_BIN_PURGE_MAX_IDS = 100

export interface RecycleBinBulkItemFailure {
  entityId: string
  code: string
  message: string
}

export interface RecycleBinBulkPurgeResult {
  entityType: RecycleBinListItem['entityType']
  purgedCount: number
  succeeded: string[]
  failed: RecycleBinBulkItemFailure[]
  /** G7: the purged rows are gone (cases and runs only with ALLOW_TRUE_PURGE); false while nothing was purged. */
  deleted: boolean
  /** G7 (D-a): large runs queued as run_purge jobs (also in `succeeded`). */
  jobs: { entityId: string; jobId: string }[]
  /** WI-45: a chunk's request failed, so the client stopped; reload the Recycle Bin to show the truth. */
  incomplete?: boolean
}

export interface RecycleBinBulkRestoreResult {
  entityType: RecycleBinListItem['entityType']
  restoredCount: number
  succeeded: string[]
  failed: RecycleBinBulkItemFailure[]
  /** WI-45: a chunk's request failed, so the client stopped; reload the Recycle Bin to show the truth. */
  incomplete?: boolean
  /** BUG-495: restored runs the automation retention job had moved, now pinned (ids, also in `succeeded`). */
  pinned?: string[]
}

function chunkIds(ids: string[], size: number = RECYCLE_BIN_BULK_MAX_IDS): string[][] {
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size))
  }
  return chunks
}

const NOT_ATTEMPTED_MESSAGE = 'Not attempted after an earlier error.'

/**
 * Sends one chunk at a time and keeps every chunk's result (WI-45). A request that fails (an API error
 * or the network) stops the loop: its IDs are REQUEST_FAILED (it may still have finished on the server)
 * and the rest NOT_ATTEMPTED, with `incomplete` set. A chunk the server stopped part-way (an
 * UNEXPECTED_ERROR item) also ends the loop, the remaining chunks NOT_ATTEMPTED.
 */
async function runRecycleBinChunks(
  projectId: string,
  action: 'purge' | 'restore',
  entityType: RecycleBinListItem['entityType'],
  entityIds: string[],
): Promise<{
  succeeded: string[]
  failed: RecycleBinBulkItemFailure[]
  deleted: boolean
  jobs: { entityId: string; jobId: string }[]
  pinned: string[]
  incomplete: boolean
}> {
  const succeeded: string[] = []
  const failed: RecycleBinBulkItemFailure[] = []
  const jobs: { entityId: string; jobId: string }[] = []
  const pinned: string[] = []
  let deleted = false
  const chunks = chunkIds(entityIds, action === 'purge' ? RECYCLE_BIN_PURGE_MAX_IDS : RECYCLE_BIN_BULK_MAX_IDS)
  const notAttempted = (from: number) => {
    for (const chunk of chunks.slice(from)) {
      for (const entityId of chunk) failed.push({ entityId, code: 'NOT_ATTEMPTED', message: NOT_ATTEMPTED_MESSAGE })
    }
  }
  for (const [index, chunk] of chunks.entries()) {
    type ChunkResult = {
      succeeded: string[]
      failed: RecycleBinBulkItemFailure[]
      deleted?: boolean
      jobs?: { entityId: string; jobId: string }[]
      pinned?: string[]
    }
    let result: ChunkResult
    try {
      result = await parseResponse<ChunkResult>(
        await testlaneFetch(`/api/projects/${projectId}/recycle-bin/${action}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entityType, entityIds: chunk }),
        }),
      )
    } catch (err) {
      // A permission error refuses the whole request before anything changed: nothing to keep.
      if (index === 0 && err instanceof TestlaneApiError && err.code === 'INSUFFICIENT_PERMISSIONS') throw err
      for (const entityId of chunk) {
        failed.push({ entityId, code: 'REQUEST_FAILED', message: "The server didn't confirm these." })
      }
      notAttempted(index + 1)
      return { succeeded, failed, deleted, jobs, pinned, incomplete: true }
    }
    if (result.succeeded.length > 0 && result.deleted) deleted = true
    jobs.push(...(result.jobs ?? []))
    pinned.push(...(result.pinned ?? []))
    succeeded.push(...result.succeeded)
    failed.push(...result.failed)
    if (result.failed.some((item) => item.code === 'UNEXPECTED_ERROR')) {
      notAttempted(index + 1)
      break
    }
  }
  return { succeeded, failed, deleted, jobs, pinned, incomplete: false }
}

export async function purgeRealRecycleBinItems(
  projectId: string,
  entityType: RecycleBinListItem['entityType'],
  entityIds: string[],
): Promise<RecycleBinBulkPurgeResult> {
  const result = await runRecycleBinChunks(projectId, 'purge', entityType, entityIds)
  return { entityType, purgedCount: result.succeeded.length, ...result }
}

export async function restoreRealRecycleBinItems(
  projectId: string,
  entityType: RecycleBinListItem['entityType'],
  entityIds: string[],
): Promise<RecycleBinBulkRestoreResult> {
  const { succeeded, failed, incomplete, pinned } = await runRecycleBinChunks(projectId, 'restore', entityType, entityIds)
  return { entityType, restoredCount: succeeded.length, succeeded, failed, incomplete, pinned }
}

export async function createRealFolder(
  projectId: string,
  body: { name: string; parentId?: string | null; description?: string },
): Promise<RealFolder> {
  return parseResponse<RealFolder>(
    await testlaneFetch(`/api/projects/${projectId}/folders`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function updateRealFolder(
  projectId: string,
  folderId: string,
  body: { name?: string; parentId?: string | null },
): Promise<RealFolder> {
  return parseResponse<RealFolder>(
    await testlaneFetch(`/api/projects/${projectId}/folders/${folderId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export interface RealFolderRecycleResult {
  recycledFolderCount: number
  /** Cases moved to No folder. */
  unfiledCaseCount: number
  /** WI-163: cases sent to the case recycle bin with the folder. */
  recycledCaseCount: number
  /** WI-163: cases the delete kept, in No folder, because they have run results. */
  keptCaseCount: number
}

/** WI-163: the folder delete dialog's counts, from the server (subtree-wide, binned cases left out). */
export interface RealFolderRecyclePreview {
  subfolderCount: number
  caseCount: number
  archivedCount: number
  withResultsCount: number
}

/**
 * Recycle a folder and its subtree. `cases: 'delete'` (WI-163) sends the cases to the case recycle bin too; at
 * 1,000 or more the server answers with a queued job instead of the result.
 */
export async function deleteRealFolder(
  projectId: string,
  folderId: string,
  options: { cases?: 'keep' | 'delete' } = {},
): Promise<RealFolderRecycleResult | QueuedBulkJob> {
  const query = options.cases === 'delete' ? '?cases=delete' : ''
  return parseResponse<RealFolderRecycleResult | QueuedBulkJob>(
    await testlaneFetch(`/api/projects/${projectId}/folders/${folderId}${query}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

export async function fetchFolderRecyclePreview(projectId: string, folderId: string): Promise<RealFolderRecyclePreview> {
  return parseResponse<RealFolderRecyclePreview>(
    await testlaneFetch(`/api/projects/${projectId}/folders/${folderId}/recycle-preview`, {
      credentials: 'same-origin',
    }),
  )
}

/** WI-163: the cases deleted with the folder come back too; 1,000 or more come back through a queued job. */
export async function restoreRealFolder(
  projectId: string,
  folderId: string,
): Promise<{ restoredFolderCount: number; restoredCaseCount: number } | QueuedBulkJob> {
  return parseResponse<{ restoredFolderCount: number; restoredCaseCount: number } | QueuedBulkJob>(
    await testlaneFetch(`/api/projects/${projectId}/folders/${folderId}/restore`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}

/**
 * Add a comment to a case definition (new-tables candidate, Phase C).
 * `stepId` null/omitted => a general/case-level comment; a step id => a step
 * comment. The author is the session actor server-side — never sent here.
 * Returns the created RealCaseComment (real id + resolved createdAt/authorId).
 */
export async function addRealCaseComment(
  projectId: string,
  caseId: string,
  body: { stepId?: string | null; body: string },
): Promise<RealCaseComment> {
  return parseResponse<RealCaseComment>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}/comments`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** BUG-188: move the dragged cases before (or after) an anchor case, or to the end. */
export async function reorderRealCases(
  projectId: string,
  body: {
    movedCaseIds: string[]
    beforeCaseId?: string | null
    afterCaseId?: string | null
    targetFolderId?: string | null
  },
): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/reorder`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export interface BulkCasesBody {
  caseIds?: string[]
  scope?: CaseBulkActionScope
  action: BulkCaseAction
  assignedTo?: string | null
  folderId?: string | null
  /** copy: Clone (each case's own folder, "(copy)" title) or Copy (into folderId). */
  preset?: 'clone' | 'copy'
  keepTags?: boolean
  keepRequirements?: boolean
  /** SN-17: copy or move into a folder of this project (omitted = the current one). */
  targetProjectId?: string
  /** SN-17: `scope` is one folder, and its subfolders come too. */
  withFolders?: boolean
  /** set_fields (WI-136): the field edit. */
  set?: BulkCasesSet
}

type BulkCasesSyncResult = {
  ok: true
  count?: number
  /** set_fields (WI-136). */
  unchanged?: number
  skipped?: BulkCasesSkipped[]
  changedIds?: string[]
  transfer?: CaseTransferSummary
}

export async function bulkUpdateRealCases(
  projectId: string,
  body: BulkCasesBody,
): Promise<BulkCasesSyncResult | QueuedBulkJob> {
  return parseResponse<BulkCasesSyncResult | QueuedBulkJob>(
    await testlaneFetch(`/api/projects/${projectId}/cases/bulk`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** WI-12: what Add to run would add (cases already in the run are reported as skipped). */
export async function previewAddCasesToRun(
  projectId: string,
  body: { runId: string; caseIds?: string[]; scope?: CaseBulkScope },
): Promise<BulkCasesPreview> {
  return parseResponse<BulkCasesPreview>(
    await testlaneFetch(`/api/projects/${projectId}/cases/bulk/preview`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add_to_run', ...body }),
    }),
  )
}

/** BUG-166: the server's count (and skips) for a bulk action, before the user confirms. */
export async function previewBulkCases(
  projectId: string,
  body: BulkCasesBody,
): Promise<BulkCasesPreview> {
  return parseResponse<BulkCasesPreview>(
    await testlaneFetch(`/api/projects/${projectId}/cases/bulk/preview`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function fetchRealCaseVersions(
  projectId: string,
  caseId: string,
): Promise<RealCaseVersion[]> {
  const data = await parseResponse<{ versions: RealCaseVersion[] }>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}/versions`, {
      credentials: 'same-origin',
    }),
  )
  return data.versions
}

export async function fetchRealCaseVersionsForProject(
  projectId: string,
): Promise<RealCaseVersion[]> {
  const data = await parseResponse<{ versions: RealCaseVersion[] }>(
    await testlaneFetch(`/api/projects/${projectId}/case-versions`, { credentials: 'same-origin' }),
  )
  return data.versions
}

export async function restoreRealCaseVersion(
  projectId: string,
  caseId: string,
  versionNo: number,
): Promise<RealCase> {
  return parseResponse<RealCase>(
    await testlaneFetch(`/api/projects/${projectId}/cases/${caseId}/versions/${versionNo}/restore`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

/** True if `id` looks like a real 26-char DB ULID (vs a local newId() temp id
 * like 'case-1720000000000-1'). Matches the API's zod `ulid` check (length 26;
 * temp ids always contain '-' separators so they can never be 26 plain chars). */
export function isRealId(id: string | null | undefined): id is string {
  return typeof id === 'string' && /^[0-9A-Za-z]{26}$/.test(id)
}

export const REAL_CASE_TYPES: readonly RealCaseType[] = [
  'functional',
  'smoke',
  'regression',
  'integration',
  'security',
]

/** Frontend Case.type is a free-form Capitalized string ('Functional', …);
 * the DB enum is lowercase and closed. Unknown values fall back to
 * 'functional' rather than failing the request. */
export function toRealCaseType(type: string | undefined): RealCaseType {
  const lower = (type ?? '').trim().toLowerCase()
  return (REAL_CASE_TYPES as readonly string[]).includes(lower)
    ? (lower as RealCaseType)
    : 'functional'
}

export function toLocalCaseType(type: RealCaseType): string {
  return type.charAt(0).toUpperCase() + type.slice(1)
}

export function toRealPriority(priority: CasePriority | undefined): RealCasePriority {
  return PRIORITY_TO_LEGACY[priority ?? 'Medium'] ?? 'medium'
}

export function toLocalPriority(priority: RealCasePriority): CasePriority {
  return LEGACY_TO_PRIORITY[priority as Priority] ?? 'Medium'
}

export function realFolderToLocal(f: RealFolderListItem): Folder {
  return {
    id: f.id,
    projectId: f.projectId,
    name: f.name,
    parentId: f.parentId,
    caseCount: f.caseCount,
  }
}

/** Map a server case comment onto the local StepComment/CaseComment shape. */
function realCommentToLocal(cm: RealCaseComment): { id: string; author: string; createdAt: string; body: string } {
  return {
    id: cm.id,
    author: cm.authorName ?? 'Unknown user',
    createdAt: cm.createdAt,
    body: cm.body,
  }
}

/** Server CaseDetail -> frontend Case. Comments (general + per-step, Phase C)
 * and requirement links (Phase D) are now server-backed and mapped here, as is
 * the template (WI-135). The remaining local-only fields (custom field values,
 * references) come back empty — FreshProvider's sync reducer merges those in from any existing
 * local copy of the same case. */
export function realCaseToLocal(c: RealCase): Case {
  const commentsByStep = new Map<string, ReturnType<typeof realCommentToLocal>[]>()
  const generalComments: ReturnType<typeof realCommentToLocal>[] = []
  for (const cm of c.comments) {
    if (cm.testCaseStepId == null) {
      generalComments.push(realCommentToLocal(cm))
    } else {
      const list = commentsByStep.get(cm.testCaseStepId) ?? []
      list.push(realCommentToLocal(cm))
      commentsByStep.set(cm.testCaseStepId, list)
    }
  }
  return {
    id: c.id,
    caseKey: c.caseRef,
    projectId: c.projectId,
    title: c.title,
    folderId: c.folderId,
    priority: toLocalPriority(c.priority),
    type: toLocalCaseType(c.type),
    preconditions: c.preconditions ?? undefined,
    summary: c.description ?? undefined,
    template: c.template ?? 'steps',
    stepsText: c.stepsText ?? undefined,
    expectedResultText: c.expectedResultText ?? undefined,
    steps: c.steps.map(
      (s): CaseStep => ({
        id: s.id,
        action: s.action,
        expected: s.expectedResult ?? '',
        comments: commentsByStep.get(s.id) ?? [],
      }),
    ),
    generalComments,
    tags: c.tags,
    updatedAt: c.updatedAt,
    createdAt: c.createdAt,
    createdBy: c.createdBy,
    createdByName: c.createdByName ?? null,
    createdByIsActive: c.createdByIsActive ?? null,
    assignee: c.assignedToName ?? undefined,
    // WI-72: the owner's id, what the Owner drop-downs and saves use.
    assigneeId: c.assignedTo ?? undefined,
    requirementIds: c.requirementIds ?? [],
    defectIds: c.defectIds ?? [],
    position: c.position,
    automationStatus: c.automationStatus,
    lastResult: c.lastResult,
    // Server-authoritative archive flag → local archivedAt (timestamp value is
    // display-only; the server stores a boolean). Pre-existing Archive feature
    // — this mapping stays synthetic on purpose (Files that must NOT change).
    ...(c.isArchived ? { archivedAt: c.updatedAt } : {}),
    ...(c.recycledAt ? { recycledAt: c.recycledAt } : {}),
  }
}

/** Server CaseVersionIO → frontend CaseVersion. */
export function realCaseVersionToLocal(v: RealCaseVersion): CaseVersion {
  const snap = v.snapshot ?? { title: '', priority: 'medium', type: 'functional' }
  return {
    id: v.id,
    caseId: v.caseId,
    versionNo: v.versionNo,
    editedAt: v.createdAt,
    editedBy: v.createdByName ?? 'Unknown user',
    changes: v.changes,
    snapshot: {
      title: snap.title,
      summary: snap.summary ?? snap.description ?? undefined,
      preconditions: snap.preconditions ?? undefined,
      priority: toLocalPriority(snap.priority as RealCasePriority),
      type: toLocalCaseType(
        (REAL_CASE_TYPES as readonly string[]).includes((snap.type ?? '').toLowerCase())
          ? ((snap.type ?? '').toLowerCase() as RealCaseType)
          : 'functional',
      ),
      assignee: snap.assignee ?? undefined,
      tags: snap.tags,
      template: snap.template ?? 'steps',
      stepsText: snap.stepsText ?? undefined,
      expectedResultText: snap.expectedResultText ?? undefined,
      steps: (snap.steps ?? []).map(
        (s): CaseStep => ({
          id: s.id ?? `step-${Math.random().toString(36).slice(2)}`,
          action: s.action,
          expected: s.expected ?? s.expectedResult ?? '',
          comments: [],
        }),
      ),
    },
  }
}

/** Map local steps to the API step shape. Non-ULID (temp) step ids are
 * omitted so the server generates fresh ones; steps with an empty action are
 * dropped from the request entirely (the API rejects them with a 400 — they
 * stay local-only until given an action). */
function localStepsToReal(steps: CaseStep[]): Array<{ id?: string; action: string; expectedResult?: string | null }> {
  return steps
    .filter((s) => s.action.trim().length > 0)
    .map((s) => ({
      ...(isRealId(s.id) ? { id: s.id } : {}),
      action: s.action,
      expectedResult: s.expected.trim().length > 0 ? s.expected : null,
    }))
}

/** WI-135: a Text block, or null when blank (the server stores '' as NULL). */
function textBlock(value: string | undefined): string | null {
  return value?.trim() ? value : null
}

function cleanTags(tags: string[] | undefined): string[] {
  return (tags ?? []).map((t) => t.trim()).filter(Boolean)
}

/**
 * Build the POST /cases body from the local optimistic-create data.
 * `resolveFolderId` maps a (possibly temp) local folder id to its real ULID,
 * returning undefined when it can't — in which case the case is created
 * Unfiled server-side (the folder reference heals on the next full save/sync).
 */
export function localCaseToCreateBody(
  data: Pick<Case, 'title' | 'folderId' | 'priority' | 'type' | 'preconditions' | 'steps'> &
    Partial<Pick<Case, 'tags' | 'assigneeId' | 'summary' | 'customFieldValues' | 'template' | 'stepsText' | 'expectedResultText'>>,
  resolveFolderId: (id: string) => string | undefined,
  options?: { creationSource?: 'quick_create' | 'duplicate' | 'copy' | 'import' },
): CreateRealCaseBody {
  const realFolderId = data.folderId ? resolveFolderId(data.folderId) : undefined
  return {
    ...(realFolderId ? { folderId: realFolderId } : {}),
    title: data.title,
    priority: toRealPriority(data.priority),
    type: toRealCaseType(data.type),
    ...(data.preconditions?.trim() ? { preconditions: data.preconditions } : {}),
    ...(data.summary?.trim() ? { description: data.summary } : {}),
    tags: cleanTags(data.tags),
    // WI-72: the picked member's user id; '' or absent = unassigned.
    assignedTo: data.assigneeId || null,
    // WI-135: a Text case sends its two blocks and no steps (TEMPLATE_MISMATCH otherwise).
    ...(data.template === 'text'
      ? { template: 'text' as const, stepsText: textBlock(data.stepsText), expectedResultText: textBlock(data.expectedResultText) }
      : { steps: localStepsToReal(data.steps ?? []) }),
    customFieldValues: data.customFieldValues ?? {},
    ...(options?.creationSource ? { creationSource: options.creationSource } : {}),
  }
}

/**
 * Build a PATCH /cases/[caseId] body from a partial local patch (also used
 * for replaceCase's whole-object save — a full Case is just a patch with
 * every key present). `customFieldValues` is sent when the patch has it, in
 * the same PATCH (WI-46). Returns null when the patch touches only local-only
 * fields (comments, requirement links, …) so callers can skip the request
 * entirely.
 */
export function localCasePatchToUpdateBody(
  patch: Partial<Case>,
  resolveFolderId: (id: string) => string | undefined,
): UpdateRealCaseBody | null {
  const body: UpdateRealCaseBody = {}
  if (patch.title !== undefined && patch.title.trim().length > 0) body.title = patch.title
  if ('folderId' in patch) {
    if (patch.folderId == null) {
      body.folderId = null
    } else {
      const real = resolveFolderId(patch.folderId)
      // Unresolvable temp folder id: leave folderId out of the request rather
      // than mis-filing the case — heals on the next save/sync.
      if (real) body.folderId = real
    }
  }
  if (patch.priority !== undefined) body.priority = toRealPriority(patch.priority)
  if (patch.type !== undefined) body.type = toRealCaseType(patch.type)
  if ('preconditions' in patch) body.preconditions = patch.preconditions?.trim() ? patch.preconditions : null
  if ('summary' in patch) body.description = patch.summary?.trim() ? patch.summary : null
  if ('tags' in patch) body.tags = cleanTags(patch.tags)
  // WI-72: the owner goes by id. A save that didn't touch Owner sends the stored id back unchanged (an
  // owner who has since left the project included); the display name (`assignee`) is never sent.
  if ('assigneeId' in patch) body.assignedTo = patch.assigneeId || null
  // WI-135: the template rides on every PATCH that has one, so the server never reads a Text case's
  // body as a Steps case's; a Text case never sends steps (the switch deletes them server-side).
  if (patch.template !== undefined) body.template = patch.template
  if ('stepsText' in patch) body.stepsText = textBlock(patch.stepsText)
  if ('expectedResultText' in patch) body.expectedResultText = textBlock(patch.expectedResultText)
  if (patch.steps !== undefined && patch.template !== 'text') body.steps = localStepsToReal(patch.steps)
  if (patch.template === 'steps') {
    // A Steps case carries no Text bodies; send them only to clear them.
    if (body.stepsText !== undefined) body.stepsText = null
    if (body.expectedResultText !== undefined) body.expectedResultText = null
  }
  // WI-46: custom field values ride on the same PATCH (one transaction); callers leave the key out when unchanged.
  if ('customFieldValues' in patch) body.customFieldValues = patch.customFieldValues ?? {}
  return Object.keys(body).length > 0 ? body : null
}
