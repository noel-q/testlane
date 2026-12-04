/**
 * One pass over a project's folder list, so a tree never filters every folder per rendered node
 * (large-project-pickers task-03; F2's tree uses it in task-07). Build it once per folder list with
 * `useMemo`; every lookup after that is a map read.
 */

export interface IndexedFolder {
  id: string
  name: string
  parentId?: string | null
}

export interface FolderIndex<F extends IndexedFolder = IndexedFolder> {
  byId: Map<string, F>
  /** Root folders when `parentId` is null. Sorted by name, as the Test Cases tree sorts. */
  childrenOf: (parentId: string | null) => F[]
  parentOf: (id: string) => F | undefined
  /** Root first, the folder itself left out. */
  ancestorsOf: (id: string) => F[]
  /** Every folder below `id`, depth first; the folder itself left out. */
  descendantsOf: (id: string) => F[]
  /** True when `id` is `ancestorId` or below it. */
  isWithin: (id: string, ancestorId: string) => boolean
}

const EMPTY: never[] = []

/**
 * Above this many folders the Test Cases tree starts with every root collapsed (F2, Riley 2026-10-02);
 * at or below it, every root opens on project load.
 */
export const FOLDER_COLLAPSE_THRESHOLD = 500

export function buildFolderIndex<F extends IndexedFolder>(folders: readonly F[]): FolderIndex<F> {
  const byId = new Map<string, F>()
  for (const folder of folders) byId.set(folder.id, folder)
  const children = new Map<string | null, F[]>()
  for (const folder of folders) {
    // A folder whose parent isn't in the list is shown as a root, as the tree does today.
    const parent = folder.parentId && byId.has(folder.parentId) ? folder.parentId : null
    const list = children.get(parent)
    if (list) list.push(folder)
    else children.set(parent, [folder])
  }
  for (const list of children.values()) list.sort((a, b) => a.name.localeCompare(b.name))

  const childrenOf = (parentId: string | null) => children.get(parentId) ?? EMPTY
  const parentOf = (id: string) => {
    const parentId = byId.get(id)?.parentId
    return parentId ? byId.get(parentId) : undefined
  }
  const ancestorsOf = (id: string) => {
    const out: F[] = []
    const seen = new Set<string>([id])
    let parent = parentOf(id)
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id)
      out.unshift(parent)
      parent = parentOf(parent.id)
    }
    return out
  }
  const descendantsOf = (id: string) => {
    const out: F[] = []
    const stack = [...childrenOf(id)].reverse()
    const seen = new Set<string>([id])
    while (stack.length > 0) {
      const next = stack.pop()!
      if (seen.has(next.id)) continue
      seen.add(next.id)
      out.push(next)
      const kids = childrenOf(next.id)
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!)
    }
    return out
  }
  // Called per id per visible row by the picker's folder states: walks parents without building arrays.
  const isWithin = (id: string, ancestorId: string) => {
    let current: string | null | undefined = id
    for (let steps = 0; current && steps <= byId.size; steps += 1) {
      if (current === ancestorId) return true
      current = byId.get(current)?.parentId
    }
    return false
  }

  return { byId, childrenOf, parentOf, ancestorsOf, descendantsOf, isWithin }
}
