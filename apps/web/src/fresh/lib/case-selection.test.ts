/**
 * The case picker's selection model (large-project-pickers task-03).
 * Run: pnpm --filter @testlane/web test:case-selection
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildFolderIndex } from './folder-index'
import {
  EMPTY_CASE_SELECTION,
  coveredByText,
  coveringFolderId,
  deselectCases,
  dropStaleSearchScopes,
  folderParam,
  folderState,
  isCaseSelected,
  toggleCase,
  toggleFolder,
  toggleSearchScope,
  type CaseSelection,
} from './case-selection'

// A (A1, A2 (A2a)), B, and Unfiled.
const index = buildFolderIndex([
  { id: 'B', name: 'Beta', parentId: null },
  { id: 'A', name: 'Alpha', parentId: null },
  { id: 'A2', name: 'Two', parentId: 'A' },
  { id: 'A1', name: 'One', parentId: 'A' },
  { id: 'A2a', name: 'Deep', parentId: 'A2' },
])
const caseFolder: Record<string, string | null> = { a1: 'A', a2: 'A', a3: 'A', c1: 'A1', c2: 'A1', d1: 'A2a', b1: 'B', u1: null }
const folderOf = (id: string) => caseFolder[id]
const row = (id: string) => ({ id, folderId: caseFolder[id]! })
const sub = { A: 4, A1: 0, A2: 1, A2a: 0, B: 0 } as Record<string, number>
const fold = (sel: CaseSelection, folderId: string | null) => toggleFolder(sel, index, folderId, folderOf, folderId ? sub[folderId]! : 0).selection
const pick = (sel: CaseSelection, id: string, listedUnder?: string) => toggleCase(sel, index, row(id), listedUnder).selection
const state = (sel: CaseSelection, folderId: string | null) => folderState(sel, index, folderId, folderOf, folderId ? sub[folderId]! : 0)

describe('folder index', () => {
  it('sorts children by name and answers ancestors and descendants', () => {
    assert.deepEqual(index.childrenOf(null).map((f) => f.id), ['A', 'B'])
    assert.deepEqual(index.childrenOf('A').map((f) => f.id), ['A1', 'A2'])
    assert.deepEqual(index.ancestorsOf('A2a').map((f) => f.id), ['A', 'A2'])
    assert.deepEqual(index.descendantsOf('A').map((f) => f.id), ['A1', 'A2', 'A2a'])
    assert.equal(index.isWithin('A2a', 'A'), true)
    assert.equal(index.isWithin('B', 'A'), false)
  })
})

describe('folders', () => {
  it('checking a folder, then unchecking 3 of its cases: one folder scope with 3 excludes, folder partly checked', () => {
    let sel = fold(EMPTY_CASE_SELECTION, 'A')
    sel = pick(pick(pick(sel, 'a1'), 'a2'), 'c1')
    assert.deepEqual(sel.scopes, [{ kind: 'folder', folderId: 'A', includeSubfolders: true }])
    assert.deepEqual(sel.excludeIds, ['a1', 'a2', 'c1'])
    assert.deepEqual(sel.includeIds, [])
    assert.equal(state(sel, 'A'), 'mixed')
    assert.equal(state(sel, 'A1'), 'mixed')
    assert.equal(state(sel, 'A2'), 'checked')
    assert.equal(isCaseSelected(sel, index, row('a3')), true)
    assert.equal(isCaseSelected(sel, index, row('a1')), false)
  })

  it('checking a parent after checking two of its children leaves one scope', () => {
    let sel = fold(fold(EMPTY_CASE_SELECTION, 'A1'), 'A2')
    assert.equal(sel.scopes.length, 2)
    assert.equal(state(sel, 'A'), 'mixed')
    sel = fold(sel, 'A')
    assert.deepEqual(sel.scopes, [{ kind: 'folder', folderId: 'A', includeSubfolders: true }])
    assert.equal(state(sel, 'A'), 'checked')
  })

  it('a parent absorbs single cases picked and left out inside it', () => {
    let sel = pick(pick(EMPTY_CASE_SELECTION, 'c1'), 'b1')
    sel = pick(fold(sel, 'A2'), 'd1')
    assert.deepEqual(sel.excludeIds, ['d1'])
    sel = fold(sel, 'A')
    assert.deepEqual(sel.includeIds, ['b1'])
    assert.deepEqual(sel.excludeIds, [])
    assert.deepEqual(sel.scopes, [{ kind: 'folder', folderId: 'A', includeSubfolders: true }])
  })

  it('unchecking a checked folder clears it', () => {
    const sel = fold(fold(EMPTY_CASE_SELECTION, 'A'), 'A')
    assert.deepEqual(sel, EMPTY_CASE_SELECTION)
  })

  it('unchecking a subfolder of a checked parent splits the parent around it', () => {
    const sel = fold(fold(EMPTY_CASE_SELECTION, 'A'), 'A2a')
    assert.deepEqual(sel.scopes, [
      { kind: 'folder', folderId: 'A', includeSubfolders: false },
      { kind: 'folder', folderId: 'A1', includeSubfolders: true },
      { kind: 'folder', folderId: 'A2', includeSubfolders: false },
    ])
    assert.equal(state(sel, 'A2a'), 'unchecked')
    assert.equal(state(sel, 'A1'), 'checked')
    assert.equal(state(sel, 'A'), 'mixed')
    assert.equal(isCaseSelected(sel, index, row('a1')), true)
    assert.equal(isCaseSelected(sel, index, row('d1')), false)
  })

  it('Unfiled is its own scope with folderId null, and the listing spells it __unfiled__', () => {
    const sel = fold(EMPTY_CASE_SELECTION, null)
    assert.deepEqual(sel.scopes, [{ kind: 'folder', folderId: null, includeSubfolders: false }])
    assert.equal(state(sel, null), 'checked')
    assert.equal(state(sel, 'A'), 'unchecked')
    assert.equal(isCaseSelected(sel, index, row('u1')), true)
    assert.equal(folderParam(null), '__unfiled__')
    assert.equal(folderParam('A'), 'A')
  })

  it('a folder with only its own cases selected shows partly checked when its subfolders hold cases', () => {
    const sel: CaseSelection = { scopes: [{ kind: 'folder', folderId: 'A', includeSubfolders: false }], includeIds: [], excludeIds: [] }
    assert.equal(state(sel, 'A'), 'mixed')
    assert.equal(state(sel, 'A2'), 'unchecked')
  })
})

describe('cases', () => {
  it('a case outside every scope is picked; picking it again unpicks it', () => {
    const sel = pick(EMPTY_CASE_SELECTION, 'b1')
    assert.deepEqual(sel.includeIds, ['b1'])
    assert.equal(state(sel, 'B'), 'mixed')
    assert.deepEqual(pick(sel, 'b1'), EMPTY_CASE_SELECTION)
  })

  it('re-checking a left-out case under a checked folder removes the exclude', () => {
    const sel = pick(pick(fold(EMPTY_CASE_SELECTION, 'A'), 'a1'), 'a1')
    assert.deepEqual(sel.excludeIds, [])
    assert.equal(state(sel, 'A'), 'checked')
  })
})

describe('search', () => {
  it('"Select all N results" adds a search scope that covers the rows listed under that text', () => {
    const sel = toggleSearchScope(EMPTY_CASE_SELECTION, ' Scale case 12 ').selection
    assert.deepEqual(sel.scopes, [{ kind: 'search', q: 'Scale case 12' }])
    assert.equal(isCaseSelected(sel, index, row('a1'), 'Scale case 12'), true)
    assert.equal(isCaseSelected(sel, index, row('a1')), false)
    assert.deepEqual(toggleSearchScope(sel, 'Scale case 12').selection.scopes, [])
  })

  it('changing the search text drops a search scope that no longer matches', () => {
    const sel = toggleSearchScope(pick(EMPTY_CASE_SELECTION, 'b1'), 'login').selection
    assert.equal(dropStaleSearchScopes(sel, 'login'), sel)
    assert.deepEqual(dropStaleSearchScopes(sel, 'logout'), { scopes: [], includeIds: ['b1'], excludeIds: [] })
  })
})

describe('caps', () => {
  it('a click that would pass 5,000 picked cases is refused with a reason', () => {
    const full: CaseSelection = { scopes: [], includeIds: Array.from({ length: 5000 }, (_, i) => `x${i}`), excludeIds: [] }
    const change = toggleCase(full, index, row('b1'))
    assert.equal(change.selection, full)
    assert.match(change.error ?? '', /5,000/)
  })

  it('a click that would pass 200 scopes is refused', () => {
    const many: CaseSelection = {
      scopes: Array.from({ length: 200 }, (_, i) => ({ kind: 'search' as const, q: `q${i}` })),
      includeIds: [],
      excludeIds: [],
    }
    const change = toggleFolder(many, index, 'B', folderOf, 0)
    assert.equal(change.selection, many)
    assert.match(change.error ?? '', /200/)
  })
})

describe('deselectCases (BUG-423, Deselect them)', () => {
  it('on a folder scope, leaves the cases out', () => {
    const sel = fold(EMPTY_CASE_SELECTION, 'A1')
    const change = deselectCases(sel, ['c1'])
    assert.equal(change.error, undefined)
    assert.deepEqual(change.selection.excludeIds, ['c1'])
    assert.deepEqual(change.selection.scopes, sel.scopes)
    assert.equal(isCaseSelected(change.selection, index, row('c1')), false)
    assert.equal(isCaseSelected(change.selection, index, row('c2')), true)
  })

  it('on picked cases, drops them from the picks', () => {
    const sel = pick(pick(EMPTY_CASE_SELECTION, 'b1'), 'u1')
    const next = deselectCases(sel, ['b1']).selection
    assert.deepEqual(next.includeIds, ['u1'])
    assert.equal(isCaseSelected(next, index, row('b1')), false)
    assert.equal(isCaseSelected(next, index, row('u1')), true)
  })

  it('on a mix, does both, and every id ends unselected', () => {
    const sel = pick(fold(EMPTY_CASE_SELECTION, 'A'), 'b1')
    const ids = ['a1', 'd1', 'b1']
    const next = deselectCases(sel, ids).selection
    assert.deepEqual(next.includeIds, [])
    for (const id of ids) assert.equal(isCaseSelected(next, index, row(id)), false, id)
    assert.equal(isCaseSelected(next, index, row('a2')), true)
  })

  it('does not repeat an id that is already left out', () => {
    const sel = pick(fold(EMPTY_CASE_SELECTION, 'A'), 'a1')
    assert.deepEqual(sel.excludeIds, ['a1'])
    assert.deepEqual(deselectCases(sel, ['a1', 'a2']).selection.excludeIds, ['a1', 'a2'])
  })

  it('a call that would pass 5,000 left-out cases is refused with the cap error', () => {
    const sel: CaseSelection = { scopes: [{ kind: 'project' }], includeIds: [], excludeIds: Array.from({ length: 4999 }, (_, i) => `x${i}`) }
    const change = deselectCases(sel, ['a1', 'a2'])
    assert.equal(change.selection, sel)
    assert.match(change.error ?? '', /5,000/)
  })
})

describe('plan mode locks (plan-tree-picker task-02)', () => {
  const caseRow = (id: string) => ({ kind: 'case' as const, id, folderId: caseFolder[id]! })
  const folderRow = (folderId: string | null) => ({ kind: 'folder' as const, folderId })

  it('locks a case under a ticked folder, naming that folder', () => {
    const sel = fold(EMPTY_CASE_SELECTION, 'A')
    assert.equal(coveringFolderId(sel, index, caseRow('c1')), 'A')
    assert.equal(coveringFolderId(sel, index, caseRow('a1')), 'A')
    assert.equal(coveredByText(index, 'A'), 'Included by Alpha. Untick that folder to choose inside it.')
  })

  it('locks a subfolder under a ticked folder, not the ticked folder itself', () => {
    const sel = fold(EMPTY_CASE_SELECTION, 'A')
    assert.equal(coveringFolderId(sel, index, folderRow('A2a')), 'A')
    assert.equal(coveringFolderId(sel, index, folderRow('A1')), 'A')
    assert.equal(coveringFolderId(sel, index, folderRow('A')), undefined)
    assert.equal(coveringFolderId(sel, index, folderRow('B')), undefined)
    assert.equal(coveringFolderId(sel, index, folderRow(null)), undefined)
  })

  it('locks an Unfiled case under the Unfiled scope', () => {
    const sel = fold(EMPTY_CASE_SELECTION, null)
    assert.equal(coveringFolderId(sel, index, caseRow('u1')), null)
    assert.equal(coveredByText(index, null), 'Included by Unfiled. Untick that folder to choose inside it.')
    assert.equal(coveringFolderId(sel, index, caseRow('b1')), undefined)
  })

  it('does not lock a case ticked on its own', () => {
    const sel = pick(EMPTY_CASE_SELECTION, 'b1')
    assert.equal(isCaseSelected(sel, index, row('b1')), true)
    assert.equal(coveringFolderId(sel, index, caseRow('b1')), undefined)
  })
})
