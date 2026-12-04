/**
 * A test plan's Folder and Static queries as a case picker selection, and back (plan-tree-picker task-02,
 * N-WI-8: pick a plan's cases and folders from a tree). Pure, no React.
 *
 * A plan's selection is the union of its Folder queries' `folderIds` (a folder with everything below it;
 * `__unfiled__` for Unfiled's own cases) and its Static queries' `caseIds`. Those two can't store "this folder
 * except X", so the picker's plan mode never offers exclusions (decision D1): a ticked folder takes its whole
 * subtree. Condition queries are never read or changed here.
 */

import type { TestQuery } from '../data/demo-model'
import { CASE_SELECTION_CAPS, UNFILED_PARAM, type CaseSelection, type CaseSelectionScope } from './case-selection'

export const NEW_FOLDER_QUERY_TITLE = 'Folder query'
export const NEW_STATIC_QUERY_TITLE = 'Static selection'

/** A folder scope's spelling in a Folder query: its id, or `__unfiled__`. */
function folderKey(scope: Extract<CaseSelectionScope, { kind: 'folder' }>): string {
  return scope.folderId ?? UNFILED_PARAM
}

function scopeFor(key: string): CaseSelectionScope {
  return key === UNFILED_PARAM
    ? { kind: 'folder', folderId: null, includeSubfolders: false }
    : { kind: 'folder', folderId: key, includeSubfolders: true }
}

function folderKeys(selection: CaseSelection): string[] {
  const out: string[] = []
  for (const scope of selection.scopes) if (scope.kind === 'folder') out.push(folderKey(scope))
  return out
}

/**
 * The plan's Folder and Static queries as one selection. A query whose ids would take the selection past the
 * picker's caps (200 scopes, 5,000 single cases) is left out and listed in `skippedQueryIds`: the tree can't
 * edit it, so Apply leaves it as it is (for example the 100,000-id `Cases` group a plan with no stored query
 * arrives with).
 */
export function selectionFromPlanQueries(queries: readonly TestQuery[]): {
  selection: CaseSelection
  skippedQueryIds: string[]
} {
  const keys = new Set<string>()
  const caseIds = new Set<string>()
  const skippedQueryIds: string[] = []
  for (const query of queries) {
    if (query.type === 'folder') {
      const fresh = [...new Set(query.folderIds ?? [])].filter((id) => !keys.has(id))
      if (keys.size + fresh.length > CASE_SELECTION_CAPS.scopes) {
        skippedQueryIds.push(query.id)
        continue
      }
      for (const id of fresh) keys.add(id)
    } else if (query.type === 'static') {
      const fresh = [...new Set(query.caseIds ?? [])].filter((id) => !caseIds.has(id))
      if (caseIds.size + fresh.length > CASE_SELECTION_CAPS.includeIds) {
        skippedQueryIds.push(query.id)
        continue
      }
      for (const id of fresh) caseIds.add(id)
    }
  }
  return {
    selection: { scopes: [...keys].map(scopeFor), includeIds: [...caseIds], excludeIds: [] },
    skippedQueryIds,
  }
}

/**
 * The plan's queries after the picker went from `before` to `after`. A folder or case in `before` but not
 * `after` is removed from every Folder or Static query holding it; one in `after` but not `before` is appended
 * to the first Folder (or Static) query the tree can edit, or to a new query at the end. Condition queries and
 * skipped queries come back unchanged and in place; a query emptied by removals stays. Nothing changed: the
 * same array (reference-equal), so the caller can skip the save.
 */
export function applySelectionToPlanQueries(
  queries: TestQuery[],
  before: CaseSelection,
  after: CaseSelection,
  makeId: () => string,
): TestQuery[] {
  const beforeKeys = new Set(folderKeys(before))
  const afterKeys = new Set(folderKeys(after))
  const beforeIds = new Set(before.includeIds)
  const afterIds = new Set(after.includeIds)
  const removedKeys = new Set([...beforeKeys].filter((k) => !afterKeys.has(k)))
  const addedKeys = [...afterKeys].filter((k) => !beforeKeys.has(k))
  const removedIds = new Set([...beforeIds].filter((id) => !afterIds.has(id)))
  const addedIds = [...afterIds].filter((id) => !beforeIds.has(id))
  if (removedKeys.size === 0 && addedKeys.length === 0 && removedIds.size === 0 && addedIds.length === 0) return queries

  const skipped = new Set(selectionFromPlanQueries(queries).skippedQueryIds)
  const editable = (q: TestQuery) => !skipped.has(q.id)
  const firstFolder = addedKeys.length > 0 ? queries.find((q) => q.type === 'folder' && editable(q)) : undefined
  const firstStatic = addedIds.length > 0 ? queries.find((q) => q.type === 'static' && editable(q)) : undefined

  const next = queries.map((q): TestQuery => {
    if (!editable(q)) return q
    if (q.type === 'folder') {
      const kept = (q.folderIds ?? []).filter((id) => !removedKeys.has(id))
      const folderIds = q === firstFolder ? [...kept, ...addedKeys.filter((k) => !kept.includes(k))] : kept
      return folderIds.length === (q.folderIds ?? []).length && folderIds.every((id, i) => id === q.folderIds?.[i])
        ? q
        : { ...q, folderIds }
    }
    if (q.type === 'static') {
      const kept = (q.caseIds ?? []).filter((id) => !removedIds.has(id))
      const keptSet = new Set(kept)
      const caseIds = q === firstStatic ? [...kept, ...addedIds.filter((id) => !keptSet.has(id))] : kept
      return caseIds.length === (q.caseIds ?? []).length && caseIds.every((id, i) => id === q.caseIds?.[i])
        ? q
        : { ...q, caseIds }
    }
    return q
  })
  if (addedKeys.length > 0 && !firstFolder) {
    next.push({ id: makeId(), title: NEW_FOLDER_QUERY_TITLE, type: 'folder', folderIds: addedKeys })
  }
  if (addedIds.length > 0 && !firstStatic) {
    next.push({ id: makeId(), title: NEW_STATIC_QUERY_TITLE, type: 'static', caseIds: addedIds })
  }
  return next.every((q, i) => q === queries[i]) && next.length === queries.length ? queries : next
}
