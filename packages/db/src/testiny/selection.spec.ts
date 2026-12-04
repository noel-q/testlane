/**
 * WI-175: a Testiny import's selection: normalising it, the folders it makes, and the keyset over chosen IDs.
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { nextSelectedIds, normaliseTestinySelection, selectedTestinyFolders } from './selection'

// 1 ─ 2 ─ 3      4 ─ 5      6
//      └─ 7
const TREE = [
  { id: 1, parentId: null },
  { id: 2, parentId: 1 },
  { id: 3, parentId: 2 },
  { id: 7, parentId: 2 },
  { id: 4, parentId: null },
  { id: 5, parentId: 4 },
  { id: 6, parentId: null },
]

describe('Testiny selection (WI-175)', () => {
  it('normalises: sorted, de-duplicated, positive integers; nothing left is the whole project', () => {
    assert.deepEqual(normaliseTestinySelection({ folderIds: [5, 2, 5], caseIds: [9, 0, -1, 3, 3] }), { folderIds: [2, 5], caseIds: [3, 9] })
    assert.deepEqual(normaliseTestinySelection({ caseIds: [4] }), { folderIds: [], caseIds: [4] })
    assert.equal(normaliseTestinySelection({ folderIds: [], caseIds: [] }), undefined)
    assert.equal(normaliseTestinySelection(undefined), undefined)
  })

  it('a chosen folder brings its subtree and its ancestors; only the subtree is read whole', () => {
    const { createIds, mapFolderIds } = selectedTestinyFolders(TREE, [2])
    assert.deepEqual([...createIds].sort((a, b) => a - b), [1, 2, 3, 7])
    assert.deepEqual(mapFolderIds, [2, 3, 7])
  })

  it("a chosen case's folder comes with its ancestors but not its subfolders, and is not read whole", () => {
    const { createIds, mapFolderIds } = selectedTestinyFolders(TREE, [6], [2])
    assert.deepEqual([...createIds].sort((a, b) => a - b), [1, 2, 6])
    assert.deepEqual(mapFolderIds, [6])
  })

  it('a folder not in the project is ignored, and a parent cycle stops', () => {
    assert.deepEqual([...selectedTestinyFolders(TREE, [99]).createIds], [])
    const cycle = [
      { id: 1, parentId: 2 },
      { id: 2, parentId: 1 },
    ]
    assert.deepEqual([...selectedTestinyFolders(cycle, [], [1]).createIds].sort(), [1, 2])
  })

  it('pages chosen IDs above the keyset in ascending order', () => {
    const ids = [3, 5, 8, 13, 21]
    assert.deepEqual(nextSelectedIds(ids, 0, 2), [3, 5])
    assert.deepEqual(nextSelectedIds(ids, 5, 2), [8, 13])
    assert.deepEqual(nextSelectedIds(ids, 6, 10), [8, 13, 21])
    assert.deepEqual(nextSelectedIds(ids, 21, 2), [])
  })
})
