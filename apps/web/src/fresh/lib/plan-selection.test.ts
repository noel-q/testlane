/**
 * A plan's Folder and Static queries as a picker selection, and back (plan-tree-picker task-02, N-WI-8).
 * Run: pnpm --filter @testlane/web test:plan-selection
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TestQuery } from '../data/demo-model'
import { buildFolderIndex } from './folder-index'
import { toggleCase, toggleFolder, type CaseSelection } from './case-selection'
import { applySelectionToPlanQueries, selectionFromPlanQueries } from './plan-selection'

// A (A1, A2), B, and Unfiled.
const index = buildFolderIndex([
  { id: 'A', name: 'Alpha', parentId: null },
  { id: 'A1', name: 'One', parentId: 'A' },
  { id: 'A2', name: 'Two', parentId: 'A' },
  { id: 'B', name: 'Beta', parentId: null },
])
const caseFolder: Record<string, string | null> = { a1: 'A1', a2: 'A2', b1: 'B', u1: null, x1: 'A1' }
const folderOf = (id: string) => caseFolder[id]
let n = 0
const makeId = () => `new-${++n}`

const cond: TestQuery = { id: 'c', title: 'High', type: 'condition', conditions: [] }
const folderQ = (id: string, folderIds: string[]): TestQuery => ({ id, title: `F ${id}`, type: 'folder', folderIds })
const staticQ = (id: string, caseIds: string[]): TestQuery => ({ id, title: `S ${id}`, type: 'static', caseIds })
const tickFolder = (sel: CaseSelection, folderId: string | null) => toggleFolder(sel, index, folderId, folderOf, 0).selection
const tickCase = (sel: CaseSelection, id: string) => toggleCase(sel, index, { id, folderId: caseFolder[id]! }).selection

describe('selectionFromPlanQueries', () => {
  it('folders become scopes with their subfolders, Unfiled its own cases; static ids become includes', () => {
    const { selection, skippedQueryIds } = selectionFromPlanQueries([cond, folderQ('f', ['A', '__unfiled__']), staticQ('s', ['b1', 'u1', 'b1'])])
    assert.deepEqual(selection.scopes, [
      { kind: 'folder', folderId: 'A', includeSubfolders: true },
      { kind: 'folder', folderId: null, includeSubfolders: false },
    ])
    assert.deepEqual(selection.includeIds, ['b1', 'u1'])
    assert.deepEqual(selection.excludeIds, [])
    assert.deepEqual(skippedQueryIds, [])
  })

  it('skips a Static query past 5,000 cases and a Folder query past 200 folders', () => {
    const big = staticQ('big', Array.from({ length: 6000 }, (_, i) => `id${i}`))
    const many = folderQ('many', Array.from({ length: 201 }, (_, i) => `f${i}`))
    const { selection, skippedQueryIds } = selectionFromPlanQueries([staticQ('s', ['b1']), big, many, folderQ('f', ['B'])])
    assert.deepEqual(skippedQueryIds, ['big', 'many'])
    assert.deepEqual(selection.includeIds, ['b1'])
    assert.equal(selection.scopes.length, 1)
  })
})

describe('applySelectionToPlanQueries', () => {
  it('round trip with no change returns the same array', () => {
    const queries = [cond, folderQ('f', ['A']), staticQ('s', ['b1'])]
    const { selection } = selectionFromPlanQueries(queries)
    assert.equal(applySelectionToPlanQueries(queries, selection, { ...selection }, makeId), queries)
  })

  it('ticking a folder appends to the first Folder query', () => {
    const queries = [cond, folderQ('f1', ['A1']), folderQ('f2', ['__unfiled__'])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickFolder(selection, 'B'), makeId)
    assert.deepEqual(next.map((q) => q.folderIds), [undefined, ['A1', 'B'], ['__unfiled__']])
    assert.equal(next[2], queries[2])
  })

  it('ticking a case with no Static query creates "Static selection" at the end', () => {
    const queries = [cond, folderQ('f', ['B'])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickCase(selection, 'a1'), () => 'made')
    assert.equal(next.length, 3)
    assert.deepEqual(next[2], { id: 'made', title: 'Static selection', type: 'static', caseIds: ['a1'] })
    assert.equal(next[0], cond)
  })

  it('ticking a folder with no Folder query creates "Folder query"', () => {
    const queries = [staticQ('s', ['b1'])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickFolder(selection, 'A'), () => 'made')
    assert.deepEqual(next[1], { id: 'made', title: 'Folder query', type: 'folder', folderIds: ['A'] })
  })

  it('unticking a case held by the second Static query removes it there only', () => {
    const queries = [staticQ('s1', ['b1']), staticQ('s2', ['u1', 'a2'])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickCase(selection, 'u1'), makeId)
    assert.equal(next[0], queries[0])
    assert.deepEqual(next[1]!.caseIds, ['a2'])
  })

  it('ticking a parent folder removes its ticked children from their queries', () => {
    const queries = [folderQ('f', ['A1', 'B']), staticQ('s', ['a2', 'u1'])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickFolder(selection, 'A'), makeId)
    assert.deepEqual(next[0]!.folderIds, ['B', 'A'])
    assert.deepEqual(next[1]!.caseIds, ['u1'])
  })

  it('a query emptied by removals stays', () => {
    const queries = [folderQ('f', ['B'])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickFolder(selection, 'B'), makeId)
    assert.deepEqual(next, [{ ...queries[0], folderIds: [] }])
  })

  it('Unfiled round-trips as __unfiled__', () => {
    const queries = [folderQ('f', ['B'])]
    const { selection } = selectionFromPlanQueries(queries)
    const ticked = applySelectionToPlanQueries(queries, selection, tickFolder(selection, null), makeId)
    assert.deepEqual(ticked[0]!.folderIds, ['B', '__unfiled__'])
    const again = selectionFromPlanQueries(ticked).selection
    assert.deepEqual(again.scopes[1], { kind: 'folder', folderId: null, includeSubfolders: false })
    const unticked = applySelectionToPlanQueries(ticked, again, tickFolder(again, null), makeId)
    assert.deepEqual(unticked[0]!.folderIds, ['B'])
  })

  it('a Static query of 6,000 ids is skipped and comes back unchanged', () => {
    const big = staticQ('big', Array.from({ length: 6000 }, (_, i) => `id${i}`))
    const queries = [big, staticQ('s', ['b1'])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickFolder(tickCase(selection, 'a1'), null), () => 'made')
    assert.equal(next[0], big)
    assert.deepEqual(next[1]!.caseIds, ['b1', 'a1'])
    assert.deepEqual(next[2], { id: 'made', title: 'Folder query', type: 'folder', folderIds: ['__unfiled__'] })
  })

  it('Condition queries keep their place', () => {
    const queries = [staticQ('s', []), cond, folderQ('f', [])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickCase(tickFolder(selection, 'B'), 'u1'), makeId)
    assert.equal(next.length, 3)
    assert.equal(next[1], cond)
    assert.deepEqual(next[0]!.caseIds, ['u1'])
    assert.deepEqual(next[2]!.folderIds, ['B'])
  })

  it('ids the tree never loaded stay put when a folder above them is ticked', () => {
    const queries = [staticQ('s', ['gone', 'b1'])]
    const { selection } = selectionFromPlanQueries(queries)
    const next = applySelectionToPlanQueries(queries, selection, tickFolder(selection, 'A'), () => 'made')
    assert.deepEqual(next[0]!.caseIds, ['gone', 'b1'])
  })
})
