/**
 * The case picker's selection model (large-project-pickers task-03): pure functions over task-01's
 * `CaseSelection`, so a picker can select a 50,000-case folder without loading its rows. The server
 * counts and resolves the same shape (`POST /api/runs/:runId/cases/preview`, `POST /api/runs/:runId/cases`).
 *
 * The model never needs every case: a folder checkbox is a scope, a single case is an include or an
 * exclude, and `folderOf` answers only for cases the picker has loaded (the only ones a user can click).
 */

import type { FolderIndex } from './folder-index'

export type CaseSelectionScope =
  | { kind: 'project' }
  /** `folderId` null is Unfiled. */
  | { kind: 'folder'; folderId: string | null; includeSubfolders: boolean }
  /** A search across the project, or within `folderId`'s subtree (null: within Unfiled). */
  | { kind: 'search'; q: string; folderId?: string | null }

export interface CaseSelection {
  scopes: CaseSelectionScope[]
  includeIds: string[]
  excludeIds: string[]
}

export const EMPTY_CASE_SELECTION: CaseSelection = { scopes: [], includeIds: [], excludeIds: [] }

/** The server's caps (task-01, `caseSelectionSchema`). */
export const CASE_SELECTION_CAPS = { scopes: 200, includeIds: 5000, excludeIds: 5000 } as const

/** The listing's query string spells Unfiled `__unfiled__`; the selection spells it null. One place converts. */
export const UNFILED_PARAM = '__unfiled__'
export function folderParam(folderId: string | null): string {
  return folderId ?? UNFILED_PARAM
}

/** Where a loaded case lives; undefined for a case the picker hasn't loaded. */
export type FolderOf = (caseId: string) => string | null | undefined

export type FolderState = 'checked' | 'mixed' | 'unchecked'

/** A change, or why it wasn't made (a cap). */
export type SelectionChange = { selection: CaseSelection; error?: undefined } | { selection: CaseSelection; error: string }

export function isEmptySelection(selection: CaseSelection): boolean {
  return selection.scopes.length === 0 && selection.includeIds.length === 0
}

/** True when `folderId` (null: Unfiled) sits in `scopeFolderId`'s subtree (or is it). */
function within(index: FolderIndex, folderId: string | null, scopeFolderId: string | null, includeSubfolders: boolean): boolean {
  if (scopeFolderId === null) return folderId === null
  if (folderId === null) return false
  if (folderId === scopeFolderId) return true
  return includeSubfolders && index.isWithin(folderId, scopeFolderId)
}

/** Does a folder scope (or the project) cover every case in `folderId`'s own list? */
function coversFolderDirect(index: FolderIndex, scope: CaseSelectionScope, folderId: string | null): boolean {
  if (scope.kind === 'project') return true
  if (scope.kind !== 'folder') return false
  return within(index, folderId, scope.folderId, scope.includeSubfolders)
}

/** Does a folder scope (or the project) cover `folderId`'s whole subtree? */
function coversSubtree(index: FolderIndex, scope: CaseSelectionScope, folderId: string | null): boolean {
  if (scope.kind === 'project') return true
  if (scope.kind !== 'folder') return false
  if (scope.folderId === null) return folderId === null
  if (folderId === null) return false
  if (scope.includeSubfolders) return index.isWithin(folderId, scope.folderId)
  return false
}

/**
 * Is this case selected? `listedUnder` is the search text a row was listed under, if it came from a search:
 * a search scope covers exactly the rows its own listing returned.
 */
export function isCaseSelected(
  selection: CaseSelection,
  index: FolderIndex,
  row: { id: string; folderId: string | null },
  listedUnder?: string,
): boolean {
  if (selection.includeIds.includes(row.id)) return true
  if (selection.excludeIds.includes(row.id)) return false
  return selection.scopes.some((scope) => {
    if (scope.kind === 'search') {
      if (listedUnder === undefined || scope.q !== listedUnder.trim()) return false
      return scope.folderId === undefined || within(index, row.folderId, scope.folderId, true)
    }
    return coversFolderDirect(index, scope, row.folderId)
  })
}

/** Checked, partly checked or unchecked, from the selection alone (never from loaded rows). */
export function folderState(
  selection: CaseSelection,
  index: FolderIndex,
  folderId: string | null,
  folderOf: FolderOf,
  /** Cases below the folder's own list (subtree minus direct), from the counts endpoint. */
  casesInSubfolders: number,
): FolderState {
  const inSubtree = (id: string) => {
    const f = folderOf(id)
    return f !== undefined && within(index, f, folderId, true)
  }
  const whole = selection.scopes.some((scope) => coversSubtree(index, scope, folderId))
  const direct = whole || selection.scopes.some((scope) => coversFolderDirect(index, scope, folderId))
  const excluded = selection.excludeIds.some(inSubtree)
  if (whole) return excluded ? 'mixed' : 'checked'
  if (direct) return excluded || casesInSubfolders > 0 ? 'mixed' : 'checked'
  const inside =
    selection.includeIds.some(inSubtree) ||
    selection.scopes.some((scope) => {
      if (scope.kind === 'folder') return scope.folderId !== folderId && within(index, scope.folderId, folderId, true)
      if (scope.kind === 'search') return scope.folderId !== undefined && within(index, scope.folderId, folderId, true)
      return false
    })
  return inside ? 'mixed' : 'unchecked'
}

/** Drops scopes, includes and excludes inside `folderId`'s subtree (a parent absorbs its children). */
function withoutInside(selection: CaseSelection, index: FolderIndex, folderId: string | null, folderOf: FolderOf): CaseSelection {
  const inSubtree = (id: string) => {
    const f = folderOf(id)
    return f !== undefined && within(index, f, folderId, true)
  }
  return {
    scopes: selection.scopes.filter((scope) => {
      if (scope.kind === 'folder') return !within(index, scope.folderId, folderId, true)
      if (scope.kind === 'search') return scope.folderId === undefined || !within(index, scope.folderId, folderId, true)
      return true
    }),
    includeIds: selection.includeIds.filter((id) => !inSubtree(id)),
    excludeIds: selection.excludeIds.filter((id) => !inSubtree(id)),
  }
}

/**
 * Removes `folderId`'s subtree from a covering scope by splitting it: the covering folder keeps its own
 * cases, and each child off the path to `folderId` becomes its own scope. Bounded by depth × siblings.
 */
function carveOut(scopes: CaseSelectionScope[], index: FolderIndex, folderId: string | null): CaseSelectionScope[] {
  const out: CaseSelectionScope[] = []
  for (const scope of scopes) {
    if (!coversSubtree(index, scope, folderId) && !(scope.kind === 'folder' && scope.folderId === folderId)) {
      out.push(scope)
      continue
    }
    if (scope.kind === 'folder' && scope.folderId === folderId) continue
    if (scope.kind === 'folder' && scope.folderId === null) continue
    // The project, or an ancestor with its subfolders: keep everything except the path down to folderId.
    const path = folderId === null ? [] : [...index.ancestorsOf(folderId).map((f) => f.id), folderId]
    let parent: string | null
    if (scope.kind === 'project') {
      if (folderId !== null) out.push({ kind: 'folder', folderId: null, includeSubfolders: false })
      parent = null
    } else {
      parent = (scope as { folderId: string }).folderId
      out.push({ kind: 'folder', folderId: parent, includeSubfolders: false })
    }
    const start = parent === null ? 0 : path.indexOf(parent) + 1
    for (let i = start; i < path.length; i += 1) {
      const onPath = path[i]!
      for (const sibling of index.childrenOf(parent)) {
        if (sibling.id !== onPath) out.push({ kind: 'folder', folderId: sibling.id, includeSubfolders: true })
      }
      if (onPath !== folderId) out.push({ kind: 'folder', folderId: onPath, includeSubfolders: false })
      parent = onPath
    }
    if (folderId === null) {
      for (const root of index.childrenOf(null)) out.push({ kind: 'folder', folderId: root.id, includeSubfolders: true })
    }
  }
  return out
}

export function capError(selection: CaseSelection): string | undefined {
  if (selection.scopes.length > CASE_SELECTION_CAPS.scopes) {
    return `A selection can hold at most ${CASE_SELECTION_CAPS.scopes} folders and searches. Select a parent folder instead.`
  }
  if (selection.includeIds.length > CASE_SELECTION_CAPS.includeIds) {
    return 'A selection can hold at most 5,000 single cases. Select a folder or the search results instead.'
  }
  if (selection.excludeIds.length > CASE_SELECTION_CAPS.excludeIds) {
    return 'A selection can leave out at most 5,000 single cases. Select smaller folders instead.'
  }
  return undefined
}

function checked(before: CaseSelection, after: CaseSelection): SelectionChange {
  const error = capError(after)
  return error ? { selection: before, error } : { selection: after }
}

/** The folder checkbox: check selects the whole subtree as one scope; uncheck clears it. */
export function toggleFolder(
  selection: CaseSelection,
  index: FolderIndex,
  folderId: string | null,
  folderOf: FolderOf,
  casesInSubfolders: number,
): SelectionChange {
  const state = folderState(selection, index, folderId, folderOf, casesInSubfolders)
  const cleared = withoutInside(selection, index, folderId, folderOf)
  if (state === 'checked') {
    return checked(selection, { ...cleared, scopes: carveOut(cleared.scopes, index, folderId) })
  }
  return checked(selection, {
    ...cleared,
    scopes: [...cleared.scopes, { kind: 'folder', folderId, includeSubfolders: folderId !== null }],
  })
}

/** One case's checkbox. */
export function toggleCase(
  selection: CaseSelection,
  index: FolderIndex,
  row: { id: string; folderId: string | null },
  listedUnder?: string,
): SelectionChange {
  const on = isCaseSelected(selection, index, row, listedUnder)
  const includeIds = selection.includeIds.filter((id) => id !== row.id)
  const excludeIds = selection.excludeIds.filter((id) => id !== row.id)
  const base = { ...selection, includeIds, excludeIds }
  if (on) {
    // Still covered by a scope once any include is gone: leave it out explicitly.
    const covered = isCaseSelected(base, index, row, listedUnder)
    return checked(selection, covered ? { ...base, excludeIds: [...excludeIds, row.id] } : base)
  }
  const covered = isCaseSelected(base, index, row, listedUnder)
  return checked(selection, covered ? base : { ...base, includeIds: [...includeIds, row.id] })
}

/** "Select all N results": the search as one scope (or the search scope removed again). */
export function toggleSearchScope(selection: CaseSelection, q: string, folderId?: string | null): SelectionChange {
  const text = q.trim()
  const same = (scope: CaseSelectionScope) =>
    scope.kind === 'search' && scope.q === text && (scope.folderId ?? undefined) === (folderId ?? undefined)
  if (selection.scopes.some(same)) return { selection: { ...selection, scopes: selection.scopes.filter((s) => !same(s)) } }
  const scope: CaseSelectionScope = folderId === undefined ? { kind: 'search', q: text } : { kind: 'search', q: text, folderId }
  return checked(selection, { ...selection, scopes: [...selection.scopes, scope] })
}

export function hasSearchScope(selection: CaseSelection, q: string): boolean {
  return selection.scopes.some((scope) => scope.kind === 'search' && scope.q === q.trim())
}

/** The search text changed: a search scope for other text no longer matches what is shown, so it goes. */
export function dropStaleSearchScopes(selection: CaseSelection, q: string): CaseSelection {
  const text = q.trim()
  const scopes = selection.scopes.filter((scope) => scope.kind !== 'search' || scope.q === text)
  return scopes.length === selection.scopes.length ? selection : { ...selection, scopes }
}

/**
 * BUG-423: "Deselect them" in the Add cases popup. Drops `ids` from the picked cases and leaves each one out
 * explicitly (an excluded id that no scope covers changes no count), so none of them stays selected however it
 * was chosen. Goes through the caps: past 5,000 left-out cases it refuses with capError's message.
 */
export function deselectCases(selection: CaseSelection, ids: readonly string[]): SelectionChange {
  const drop = new Set(ids)
  const excluded = new Set(selection.excludeIds)
  const added = [...drop].filter((id) => !excluded.has(id))
  return checked(selection, {
    ...selection,
    includeIds: selection.includeIds.filter((id) => !drop.has(id)),
    excludeIds: [...selection.excludeIds, ...added],
  })
}

/**
 * Plan mode (plan-tree-picker task-02, N-WI-8): which folder scope covers a row from above, so the row is
 * locked (ticked, disabled). A plan query can't store "this folder except X" (decision D1), so nothing inside a
 * ticked folder can be unticked. A case is covered by any folder scope that holds it (its own folder's
 * included); a folder only by a scope on a strict ancestor with its subfolders (its own scope it can untick).
 * Answers the covering folder's id (null: Unfiled), or undefined when the row isn't locked.
 */
export function coveringFolderId(
  selection: CaseSelection,
  index: FolderIndex,
  row: { kind: 'case'; id: string; folderId: string | null } | { kind: 'folder'; folderId: string | null },
): string | null | undefined {
  for (const scope of selection.scopes) {
    if (scope.kind !== 'folder') continue
    if (row.kind === 'case') {
      if (within(index, row.folderId, scope.folderId, scope.includeSubfolders)) return scope.folderId
    } else if (
      row.folderId !== null &&
      scope.folderId !== null &&
      scope.includeSubfolders &&
      scope.folderId !== row.folderId &&
      index.isWithin(row.folderId, scope.folderId)
    ) {
      return scope.folderId
    }
  }
  return undefined
}

/** The locked row's tooltip (plan-tree-picker task-02). */
export function coveredByText(index: FolderIndex, folderId: string | null): string {
  const name = folderId === null ? 'Unfiled' : (index.byId.get(folderId)?.name ?? 'a ticked folder')
  return `Included by ${name}. Untick that folder to choose inside it.`
}
