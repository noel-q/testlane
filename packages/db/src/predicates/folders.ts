/**
 * Folder-descendant walk matching `folderDescendantIds` in demo-model.ts,
 * including the `__unfiled__` sentinel (maps to folderId IS NULL).
 */

export const UNFILED_FOLDER_ID = '__unfiled__'

export interface FolderNode {
  id: string
  parentId?: string | null
}

export function folderDescendantIds(
  folders: FolderNode[],
  folderId: string | null,
): Set<string | null> {
  const ids = new Set<string | null>([folderId])
  if (folderId === null) return ids
  let changed = true
  while (changed) {
    changed = false
    for (const f of folders) {
      if (f.parentId != null && ids.has(f.parentId) && !ids.has(f.id)) {
        ids.add(f.id)
        changed = true
      }
    }
  }
  return ids
}

/** Folder ids (plus `null` for unfiled) allowed by a plan folder query. */
export function allowedFolderIdsForQuery(
  folders: FolderNode[],
  folderIds: string[] | undefined,
): Set<string | null> {
  const allowed = new Set<string | null>()
  for (const fid of folderIds ?? []) {
    if (fid === UNFILED_FOLDER_ID) {
      allowed.add(null)
    } else {
      folderDescendantIds(folders, fid).forEach((id) => allowed.add(id))
    }
  }
  return allowed
}
