/**
 * N-BUG-57: the Testiny folder selection's words.
 * Run: pnpm --filter @testlane/web test:testiny-folders
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { folderSelectionCount, folderSelectionWords } from './testiny-folder-count'

// 1 ─┬─ 2 ─── 4
//    └─ 3
// 5 (a leaf)   6 ─── 7
const folders = [
  { id: 1, parentId: null },
  { id: 2, parentId: 1 },
  { id: 3, parentId: 1 },
  { id: 4, parentId: 2 },
  { id: 5, parentId: null },
  { id: 6, parentId: null },
  { id: 7, parentId: 6 },
]

describe('folderSelectionCount and folderSelectionWords (N-BUG-57)', () => {
  it('one folder with subfolders: "1 folder and its 3 subfolders"', () => {
    assert.deepEqual(folderSelectionCount(folders, [1]), { ticked: 1, subfolders: 3 })
    assert.equal(folderSelectionWords(folderSelectionCount(folders, [1])), '1 folder and its 3 subfolders')
  })
  it('a leaf folder: "1 folder"', () => {
    assert.equal(folderSelectionWords(folderSelectionCount(folders, [5])), '1 folder')
  })
  it('two unrelated folders: "2 folders and their 4 subfolders"; leaves only: "2 folders"', () => {
    assert.equal(folderSelectionWords(folderSelectionCount(folders, [1, 6])), '2 folders and their 4 subfolders')
    assert.equal(folderSelectionWords(folderSelectionCount(folders, [4, 5])), '2 folders')
  })
  it('one subfolder is singular; large counts are grouped', () => {
    assert.equal(folderSelectionWords(folderSelectionCount(folders, [6])), '1 folder and its 1 subfolder')
    assert.equal(folderSelectionWords({ ticked: 1, subfolders: 1021 }), '1 folder and its 1,021 subfolders')
    assert.equal(folderSelectionWords({ ticked: 3, subfolders: 1019 }), '3 folders and their 1,019 subfolders')
  })
  it('nothing chosen, or no folder list yet: zero', () => {
    assert.deepEqual(folderSelectionCount(folders, []), { ticked: 0, subfolders: 0 })
    assert.deepEqual(folderSelectionCount(null, [1]), { ticked: 0, subfolders: 0 })
  })
})
