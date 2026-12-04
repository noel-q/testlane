/**
 * WI-175: what a Testiny import takes when it isn't the whole project: chosen Testiny folders (each with its whole
 * subtree) and/or Testiny case IDs; the import takes their union (D1). Pure, so the route's schema can share the limits.
 */

/** D1: at most this many folder IDs in one selection. */
export const TESTINY_SELECTION_MAX_FOLDERS = 5_000
/** D1: at most this many case IDs in one selection. */
export const TESTINY_SELECTION_MAX_CASES = 50_000

export interface TestinySelection {
  folderIds?: number[]
  caseIds?: number[]
}

/** Sorted, de-duplicated, positive integers only; `undefined` when nothing is left (the whole project). */
export function normaliseTestinySelection(selection: TestinySelection | null | undefined): Required<TestinySelection> | undefined {
  if (!selection) return undefined
  const clean = (ids: number[] | undefined) =>
    [...new Set((ids ?? []).filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b)
  const folderIds = clean(selection.folderIds)
  const caseIds = clean(selection.caseIds)
  if (folderIds.length === 0 && caseIds.length === 0) return undefined
  return { folderIds, caseIds }
}

export interface TestinyFolderNode {
  id: number
  parentId: number | null
}

/**
 * D2: the folders a selection creates: each chosen folder, its subfolders, and its ancestors up to the root; the
 * same for the folders of cases chosen by ID (`extraFolderIds`), without their subfolders. `mapFolderIds` are the
 * folders whose cases the import reads whole: the chosen folders and their subfolders only (D4).
 */
export function selectedTestinyFolders(
  folders: TestinyFolderNode[],
  chosenFolderIds: number[],
  extraFolderIds: number[] = [],
): { createIds: Set<number>; mapFolderIds: number[] } {
  const byId = new Map(folders.map((f) => [f.id, f]))
  const childrenOf = new Map<number, number[]>()
  for (const folder of folders) {
    if (folder.parentId === null) continue
    childrenOf.set(folder.parentId, [...(childrenOf.get(folder.parentId) ?? []), folder.id])
  }
  const subtree = new Set<number>()
  const stack = chosenFolderIds.filter((id) => byId.has(id))
  while (stack.length > 0) {
    const id = stack.pop()!
    if (subtree.has(id)) continue
    subtree.add(id)
    stack.push(...(childrenOf.get(id) ?? []))
  }
  const createIds = new Set(subtree)
  const addWithAncestors = (start: number) => {
    let id: number | null = start
    // A parent cycle in a broken tree stops at the first folder already seen.
    const seen = new Set<number>()
    while (id !== null && byId.has(id) && !seen.has(id)) {
      seen.add(id)
      createIds.add(id)
      id = byId.get(id)!.parentId
    }
  }
  for (const id of [...subtree, ...extraFolderIds]) addWithAncestors(id)
  return { createIds, mapFolderIds: [...subtree].sort((a, b) => a - b) }
}

/** D4: the next keyset page of chosen case IDs: up to `pageSize` IDs above `afterId`, ascending. */
export function nextSelectedIds(sortedIds: number[], afterId: number, pageSize: number): number[] {
  let lo = 0
  let hi = sortedIds.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sortedIds[mid]! <= afterId) lo = mid + 1
    else hi = mid
  }
  return sortedIds.slice(lo, lo + pageSize)
}
