/**
 * N-BUG-57: what a Testiny folder selection covers, for the Import button and the Import step. A ticked folder brings
 * every folder under it (WI-175, D2), so the count is the ticked folders plus their subfolders; the words keep the two
 * apart ("1 folder and its 1,021 subfolders") so a person who ticked one folder isn't told they chose 1,022. Pure.
 */

export interface TestinyFolderLink {
  id: number
  parentId: number | null
}

export interface FolderSelectionCount {
  /** The ticked folders that no ticked ancestor already brings. */
  ticked: number
  /** The folders under them, each counted once. */
  subfolders: number
}

/** `chosenFolderIds` are the ticked folders without those a ticked ancestor brings (the dialog's own list). */
export function folderSelectionCount(folders: TestinyFolderLink[] | null | undefined, chosenFolderIds: number[]): FolderSelectionCount {
  if (!folders || chosenFolderIds.length === 0) return { ticked: 0, subfolders: 0 }
  const children = new Map<number, number[]>()
  for (const f of folders) if (f.parentId !== null) children.set(f.parentId, [...(children.get(f.parentId) ?? []), f.id])
  const chosen = new Set(chosenFolderIds)
  const covered = new Set<number>()
  const stack = [...chosen]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (covered.has(id)) continue
    covered.add(id)
    stack.push(...(children.get(id) ?? []))
  }
  return { ticked: chosen.size, subfolders: covered.size - chosen.size }
}

/** "1 folder", "3 folders", "1 folder and its 1,021 subfolders", "3 folders and their 1,019 subfolders". */
export function folderSelectionWords({ ticked, subfolders }: FolderSelectionCount): string {
  const folders = `${ticked.toLocaleString('en-US')} ${ticked === 1 ? 'folder' : 'folders'}`
  if (subfolders === 0) return folders
  return `${folders} and ${ticked === 1 ? 'its' : 'their'} ${subfolders.toLocaleString('en-US')} ${subfolders === 1 ? 'subfolder' : 'subfolders'}`
}
