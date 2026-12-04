import { normalizeImportText } from './migration'

/** Parent cycles in stored data must not hang the import. */
const MAX_FOLDER_DEPTH = 64

export type FolderPathSource = {
  id: string
  parentId: string | null
  name: string
  position?: number | null
}

/** Normalise a stored folder name the way `splitFolderPath` normalises a CSV segment. */
function normalizeFolderSegment(name: string): string {
  return normalizeImportText(name).trim()
}

/**
 * Full path (`A > B > C`) → folder id for every existing folder, keyed the way
 * the import builds `pathSoFar`, so a CSV path that already exists resolves to
 * it at any depth (BUG-189). Where a path is already duplicated, the folder with
 * the lowest position wins, so the choice is the same on every batch.
 */
export function buildFolderPathIndex(folders: FolderPathSource[]): Map<string, string> {
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const pathById = new Map<string, string | null>()

  function pathOf(folder: FolderPathSource): string | null {
    if (pathById.has(folder.id)) return pathById.get(folder.id) ?? null
    const segments: string[] = []
    let current: FolderPathSource | undefined = folder
    let depth = 0
    while (current) {
      if (depth >= MAX_FOLDER_DEPTH) {
        pathById.set(folder.id, null)
        return null
      }
      segments.unshift(normalizeFolderSegment(current.name))
      if (current.parentId && !byId.has(current.parentId)) {
        // An ancestor outside the list (recycled): no CSV path reaches this folder.
        pathById.set(folder.id, null)
        return null
      }
      current = current.parentId ? byId.get(current.parentId) : undefined
      depth += 1
    }
    // An empty name can't be matched by a CSV path (`splitFolderPath` drops empty segments).
    const path = segments.some((segment) => !segment) ? null : segments.join(' > ')
    pathById.set(folder.id, path)
    return path
  }

  const ordered = [...folders].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
  const index = new Map<string, string>()
  for (const folder of ordered) {
    const path = pathOf(folder)
    if (path && !index.has(path)) index.set(path, folder.id)
  }
  return index
}

/** Seed an import session's path cache once; later batches find it populated. */
export function seedFolderPathCache(cache: Map<string, string>, folders: FolderPathSource[]): void {
  for (const [path, id] of buildFolderPathIndex(folders)) {
    if (!cache.has(path)) cache.set(path, id)
  }
}
