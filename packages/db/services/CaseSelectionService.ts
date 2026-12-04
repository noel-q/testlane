/**
 * CaseSelectionService.ts — large-project-pickers task-01 (F4: the Add Cases popup can't reach every case).
 *
 * What a case picker needs from the server, without loading the project into the browser:
 *   - listPickerCases: one folder's direct cases, or a search, a page at a time, slim rows;
 *   - listPickerCasesByIds: slim rows for given ids, in their order (plan-tree-picker task-01);
 *   - countPickerFolders: each folder's direct and subtree count of active cases, optionally without the
 *     cases already in a run;
 *   - CaseSelection (scopes plus picked and unpicked ids): countCaseSelection and resolveCaseSelectionIds,
 *     built on one condition (selectionScopeCondition) so the number shown is the number resolved.
 *
 * No query binds more than 1,000 parameters: folder subtrees are resolved inside SQL (a recursive CTE binds
 * only the root folder id), and the picked and unpicked ids are taken in chunks sized to what the scopes
 * leave. Archived and recycled cases (both `is_archived = true`) are never listed, counted or resolved.
 */

import { and, asc, eq, gt, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import { folders, testCases, testRunCases } from '../schema'
import { db } from '../src/index'
import { assertPermission } from '../src/rbac/assert-min-role'
import { chunk as chunkArray, MAX_IN_LIST } from '../src/utils/chunk'
import { caseKeywordCondition } from './TestCaseService'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CaseSelectionScope =
  | { kind: 'project' }
  /** `folderId` null is Unfiled (`includeSubfolders` is then irrelevant). */
  | { kind: 'folder'; folderId: string | null; includeSubfolders: boolean }
  /** Search across the project, or within `folderId`'s subtree (null: within Unfiled). */
  | { kind: 'search'; q: string; folderId?: string | null }

export interface CaseSelection {
  scopes: CaseSelectionScope[]
  includeIds: string[]
  excludeIds: string[]
}

export const CASE_SELECTION_CAPS = { scopes: 200, includeIds: 5000, excludeIds: 5000 } as const

export type CaseSelectionServiceErrorCode = 'INVALID_SELECTION' | 'FOLDER_REQUIRED'

export class CaseSelectionServiceError extends Error {
  constructor(
    message: string,
    public readonly code: CaseSelectionServiceErrorCode,
  ) {
    super(message)
    this.name = 'CaseSelectionServiceError'
  }
}

export interface PickerCaseRow {
  id: string
  caseRef: string
  title: string
  folderId: string | null
  priority: string
}

export interface PickerFolderCount {
  id: string
  /** Active cases directly in the folder (without the run's, when a run is excluded). */
  direct: number
  /** The same over the folder and every folder below it. */
  subtree: number
}

/** Selection count and resolve options: `excludeRunId` leaves out that run's cases; `extra` narrows further. */
export interface SelectionQueryOptions {
  excludeRunId?: string
  extra?: SQL
}

/** Most parameters any one statement may bind (large-project-pickers, Shared rules: Large lists). */
const MAX_BOUND_PARAMS = MAX_IN_LIST

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

/** Folder ids of `folderId`'s subtree (itself included), computed in SQL: binds the root id and project only. */
function folderSubtreeIds(projectId: string, folderId: string): SQL {
  return sql`(WITH RECURSIVE picker_subtree (id) AS (
      SELECT ${folders.id} FROM ${folders} WHERE ${folders.id} = ${folderId} AND ${folders.projectId} = ${projectId}
      UNION ALL
      SELECT f.id FROM folders f INNER JOIN picker_subtree ps ON f.parent_id = ps.id
    ) SELECT id FROM picker_subtree)`
}

function folderCondition(projectId: string, folderId: string | null, includeSubfolders: boolean): SQL {
  if (folderId === null) return sql`${testCases.folderId} IS NULL`
  if (!includeSubfolders) return eq(testCases.folderId, folderId)
  return sql`${testCases.folderId} IN ${folderSubtreeIds(projectId, folderId)}`
}

function scopeCondition(projectId: string, scope: CaseSelectionScope): SQL | null {
  switch (scope.kind) {
    case 'project':
      return null
    case 'folder':
      return folderCondition(projectId, scope.folderId, scope.includeSubfolders)
    case 'search': {
      const q = scope.q.trim()
      const parts = [q ? caseKeywordCondition(q) : sql`1 = 0`]
      if (scope.folderId !== undefined) parts.push(folderCondition(projectId, scope.folderId, true))
      return and(...parts)!
    }
  }
}

/** Active cases of the project, optionally without a run's cases. Shared by every query here. */
function baseConditions(projectId: string, excludeRunId?: string): SQL[] {
  const conditions: SQL[] = [eq(testCases.projectId, projectId), eq(testCases.isArchived, false)]
  if (excludeRunId) {
    conditions.push(sql`NOT EXISTS (
      SELECT 1 FROM ${testRunCases}
       WHERE ${testRunCases.testRunId} = ${excludeRunId} AND ${testRunCases.testCaseId} = ${testCases.id}
    )`)
  }
  return conditions
}

/**
 * The scopes' union as one condition. Undefined: every case (a project scope). `1 = 0`: no scopes, so only
 * picked ids count. The single condition builder count and resolve both use (task-01, "one condition builder").
 */
export function selectionScopeCondition(projectId: string, scopes: CaseSelectionScope[]): SQL | undefined {
  if (scopes.length === 0) return sql`1 = 0`
  const parts: SQL[] = []
  for (const scope of scopes) {
    const condition = scopeCondition(projectId, scope)
    if (condition === null) return undefined
    parts.push(condition)
  }
  return parts.length === 1 ? parts[0] : or(...parts)
}

/**
 * Rows the scopes don't select. `IS NOT TRUE`, not `NOT`: for an Unfiled case `folder_id IN (…)` is NULL,
 * and `NOT NULL` would drop a picked Unfiled case from both the count and the resolve.
 */
function outsideScope(scope: SQL): SQL {
  return sql`(${scope}) IS NOT TRUE`
}

/** Parameters a statement binds: Drizzle renders `sql` and builder conditions to one params list. */
function boundParams(conditions: Array<SQL | undefined>): number {
  const present = conditions.filter((c): c is SQL => c !== undefined)
  if (present.length === 0) return 0
  return db.select({ one: sql`1` }).from(testCases).where(and(...present)).toSQL().params.length
}

/** How many ids may go in one statement next to these conditions without passing MAX_BOUND_PARAMS. */
function idChunkSize(conditions: Array<SQL | undefined>): number {
  return Math.max(50, MAX_BOUND_PARAMS - boundParams(conditions) - 10)
}

export function validateCaseSelection(selection: CaseSelection): void {
  const over: string[] = []
  if (selection.scopes.length > CASE_SELECTION_CAPS.scopes) over.push(`${CASE_SELECTION_CAPS.scopes} scopes`)
  if (selection.includeIds.length > CASE_SELECTION_CAPS.includeIds) over.push(`${CASE_SELECTION_CAPS.includeIds.toLocaleString('en-GB')} picked cases`)
  if (selection.excludeIds.length > CASE_SELECTION_CAPS.excludeIds) over.push(`${CASE_SELECTION_CAPS.excludeIds.toLocaleString('en-GB')} unpicked cases`)
  if (over.length > 0) {
    throw new CaseSelectionServiceError(`A selection can hold at most ${over.join(' and ')}. Select a folder or the search results instead.`, 'INVALID_SELECTION')
  }
}

// ---------------------------------------------------------------------------
// Count and resolve
// ---------------------------------------------------------------------------

/**
 * How many cases the selection holds: (scopes ∪ picked) − unpicked − archived − (the run's cases).
 * Counted as |scopes − run| − |scopes ∩ unpicked − run| + |picked − scopes − unpicked − run|, each part in
 * chunks that bind at most 1,000 parameters, so it agrees with resolveCaseSelectionIds' length.
 */
export async function countCaseSelection(
  projectId: string,
  selection: CaseSelection,
  options: SelectionQueryOptions = {},
): Promise<number> {
  validateCaseSelection(selection)
  const base = [...baseConditions(projectId, options.excludeRunId), ...(options.extra ? [options.extra] : [])]
  const scope = selectionScopeCondition(projectId, selection.scopes)
  const count = async (conditions: Array<SQL | undefined>) => {
    const [row] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(testCases)
      .where(and(...conditions))
    return Number(row?.n ?? 0)
  }

  const excluded = [...new Set(selection.excludeIds)]
  const picked = [...new Set(selection.includeIds)].filter((id) => !new Set(excluded).has(id))
  let total = await count([...base, scope])
  for (const part of chunkArray(excluded, idChunkSize([...base, scope]))) {
    total -= await count([...base, scope, inArray(testCases.id, part)])
  }
  const notInScope = scope === undefined ? undefined : outsideScope(scope)
  if (scope !== undefined) {
    for (const part of chunkArray(picked, idChunkSize([...base, notInScope]))) {
      total += await count([...base, notInScope, inArray(testCases.id, part)])
    }
  }
  return total
}

interface SortedId {
  id: string
  position: number
  createdAt: Date
}

function compareSort(a: SortedId, b: SortedId): number {
  if (a.position !== b.position) return a.position - b.position
  const t = a.createdAt.getTime() - b.createdAt.getTime()
  if (t !== 0) return t
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** Rows matching `conditions`, in (position, createdAt, id) order, fetched in keyset pages of 1,000. */
async function selectSortedIds(conditions: Array<SQL | undefined>, limit?: number): Promise<SortedId[]> {
  const out: SortedId[] = []
  let after: SortedId | null = null
  for (;;) {
    const keyset: SQL | undefined = after
      ? or(
          gt(testCases.position, after.position),
          and(eq(testCases.position, after.position), gt(testCases.createdAt, after.createdAt)),
          and(eq(testCases.position, after.position), eq(testCases.createdAt, after.createdAt), gt(testCases.id, after.id)),
        )
      : undefined
    const pageSize = limit !== undefined ? Math.min(MAX_IN_LIST, limit - out.length) : MAX_IN_LIST
    const page = await db
      .select({ id: testCases.id, position: testCases.position, createdAt: testCases.createdAt })
      .from(testCases)
      .where(and(...conditions, keyset))
      .orderBy(asc(testCases.position), asc(testCases.createdAt), asc(testCases.id))
      .limit(pageSize)
    out.push(...page)
    if (page.length < pageSize || (limit !== undefined && out.length >= limit)) return out
    after = page[page.length - 1]!
  }
}

/**
 * The selection's case ids in position order (position, createdAt, id), as the run takes them. Same parts
 * as countCaseSelection: the scopes' rows in keyset pages of 1,000 without the unpicked ids, then the picked
 * ids outside the scopes in chunks; merged in sort order. `limit` stops early (the preview's sample refs).
 */
export async function resolveCaseSelectionIds(
  projectId: string,
  selection: CaseSelection,
  options: SelectionQueryOptions & { limit?: number } = {},
): Promise<string[]> {
  validateCaseSelection(selection)
  const base = [...baseConditions(projectId, options.excludeRunId), ...(options.extra ? [options.extra] : [])]
  const scope = selectionScopeCondition(projectId, selection.scopes)
  const excluded = new Set(selection.excludeIds)
  const picked = [...new Set(selection.includeIds)].filter((id) => !excluded.has(id))

  const rows: SortedId[] = []
  // Scope rows: pages of 1,000; the unpicked ids are dropped here rather than bound into the statement.
  const want = options.limit !== undefined ? options.limit + excluded.size : undefined
  for (const row of await selectSortedIds([...base, scope], want)) {
    if (!excluded.has(row.id)) rows.push(row)
  }
  if (scope !== undefined) {
    const notInScope = outsideScope(scope)
    for (const part of chunkArray(picked, idChunkSize([...base, notInScope]))) {
      rows.push(...(await selectSortedIds([...base, notInScope, inArray(testCases.id, part)])))
    }
  }
  rows.sort(compareSort)
  const ids = rows.map((row) => row.id)
  return options.limit !== undefined ? ids.slice(0, options.limit) : ids
}

// ---------------------------------------------------------------------------
// Picker listing and folder counts
// ---------------------------------------------------------------------------

export interface ListPickerCasesInput {
  actorId: string
  projectId: string
  /** A folder id, or `__unfiled__`. Without `q`, required: that folder's direct cases. */
  folderId?: string
  q?: string
  excludeRunId?: string
  limit?: number
  offset?: number
}

/**
 * One page for the picker. Without `q`: a folder's direct cases (not its subtree) or Unfiled. With `q`:
 * matches across the project, or within `folderId`'s subtree. Ordered as listCases (position, createdAt,
 * id). `total` is the whole match, so "Select all N results" names the number a search scope selects.
 */
export async function listPickerCases(
  input: ListPickerCasesInput,
): Promise<{ rows: PickerCaseRow[]; total: number; hasMore: boolean }> {
  const { actorId, projectId } = input
  await assertPermission(actorId, projectId, 'testCases', 'view')
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 250)
  const offset = Math.max(input.offset ?? 0, 0)
  const q = input.q?.trim()
  const folderId = input.folderId === '__unfiled__' ? null : input.folderId
  if (!q && input.folderId === undefined) {
    throw new CaseSelectionServiceError('Give a folder, No folder or a search.', 'FOLDER_REQUIRED')
  }
  const scope: CaseSelectionScope = q
    ? { kind: 'search', q, ...(input.folderId !== undefined ? { folderId } : {}) }
    : { kind: 'folder', folderId: folderId ?? null, includeSubfolders: false }
  const where = and(...baseConditions(projectId, input.excludeRunId), selectionScopeCondition(projectId, [scope]))

  const [countRow] = await db.select({ n: sql<number>`COUNT(*)` }).from(testCases).where(where)
  const total = Number(countRow?.n ?? 0)
  const rows = await db
    .select({
      id: testCases.id,
      caseRef: testCases.caseRef,
      title: testCases.title,
      folderId: testCases.folderId,
      priority: testCases.priority,
    })
    .from(testCases)
    .where(where)
    .orderBy(asc(testCases.position), asc(testCases.createdAt), asc(testCases.id))
    .limit(limit)
    .offset(offset)
  return { rows, total, hasMore: offset + rows.length < total }
}

/**
 * Slim rows for up to 250 case ids, in the order given (plan-tree-picker task-01, N-WI-8 and N-BUG-25: the plan
 * screen shows cases the browser never loaded). Duplicates answer once, at their first position. Ids that
 * aren't an active case of this project (another project's, archived, recycled, unknown) are left out with no
 * error, so the caller learns which are gone by what's missing.
 */
export async function listPickerCasesByIds(input: {
  actorId: string
  projectId: string
  ids: string[]
}): Promise<{ rows: PickerCaseRow[] }> {
  const { actorId, projectId } = input
  await assertPermission(actorId, projectId, 'testCases', 'view')
  const ids = [...new Set(input.ids)]
  if (ids.length === 0) return { rows: [] }
  const found = await db
    .select({
      id: testCases.id,
      caseRef: testCases.caseRef,
      title: testCases.title,
      folderId: testCases.folderId,
      priority: testCases.priority,
    })
    .from(testCases)
    .where(and(...baseConditions(projectId), inArray(testCases.id, ids)))
  const byId = new Map(found.map((r) => [r.id, r]))
  const rows: PickerCaseRow[] = []
  for (const id of ids) {
    const row = byId.get(id)
    if (row) rows.push(row)
  }
  return { rows }
}

/**
 * Every live folder's direct and subtree count of active cases, plus Unfiled and the total; with
 * `excludeRunId`, without that run's cases. One GROUP BY, then the subtree roll-up as listFolders does it,
 * so without a run the numbers equal listFolders'.
 */
export async function countPickerFolders(input: {
  actorId: string
  projectId: string
  excludeRunId?: string
}): Promise<{ folders: PickerFolderCount[]; unfiled: number; total: number }> {
  const { actorId, projectId } = input
  await assertPermission(actorId, projectId, 'testCases', 'view')
  const [rows, counts] = await Promise.all([
    db
      .select({ id: folders.id, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt))),
    db
      .select({ folderId: testCases.folderId, n: sql<number>`COUNT(*)` })
      .from(testCases)
      .where(and(...baseConditions(projectId, input.excludeRunId)))
      .groupBy(testCases.folderId),
  ])
  const direct = new Map<string, number>()
  let unfiled = 0
  let total = 0
  for (const row of counts) {
    const n = Number(row.n ?? 0)
    total += n
    if (!row.folderId) unfiled = n
    else direct.set(row.folderId, n)
  }
  const parentById = new Map(rows.map((f) => [f.id, f.parentId ?? null]))
  const subtree = new Map<string, number>(rows.map((f) => [f.id, direct.get(f.id) ?? 0]))
  for (const f of rows) {
    const mine = direct.get(f.id) ?? 0
    let parentId = parentById.get(f.id) ?? null
    while (parentId) {
      subtree.set(parentId, (subtree.get(parentId) ?? 0) + mine)
      parentId = parentById.get(parentId) ?? null
    }
  }
  return {
    folders: rows.map((f) => ({ id: f.id, direct: direct.get(f.id) ?? 0, subtree: subtree.get(f.id) ?? 0 })),
    unfiled,
    total,
  }
}
