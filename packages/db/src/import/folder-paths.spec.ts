/**
 * Import folder-path seed unit tests (BUG-189).
 * Run from packages/db:
 *   node --import tsx --test src/import/folder-paths.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildFolderPathIndex, seedFolderPathCache } from './folder-paths'
import { splitFolderPath } from './migration'

/** The lookup `resolveFolderId` does: walk the CSV path, return the leaf id or the first miss. */
function resolve(cache: Map<string, string>, csvPath: string): { id?: string; firstMiss?: string } {
  let pathSoFar = ''
  let id: string | undefined
  for (const segment of splitFolderPath(csvPath)) {
    pathSoFar = pathSoFar ? `${pathSoFar} > ${segment}` : segment
    id = cache.get(pathSoFar)
    if (!id) return { firstMiss: pathSoFar }
  }
  return { id }
}

describe('buildFolderPathIndex', () => {
  it('finds an existing nested folder, so A > B creates nothing', () => {
    const cache = new Map<string, string>()
    seedFolderPathCache(cache, [
      { id: 'a', parentId: null, name: 'A', position: 1 },
      { id: 'b', parentId: 'a', name: 'B', position: 1 },
    ])
    assert.deepEqual(resolve(cache, 'A > B'), { id: 'b' })
  })

  it('matches a stored name with a trailing space or NBSP to a clean CSV segment', () => {
    const cache = new Map<string, string>()
    seedFolderPathCache(cache, [
      { id: 'a', parentId: null, name: 'A ', position: 1 },
      { id: 'b', parentId: 'a', name: 'B ', position: 1 },
    ])
    assert.deepEqual(resolve(cache, 'A'), { id: 'a' })
    assert.deepEqual(resolve(cache, 'A > B'), { id: 'b' })
  })

  it('resolves an already-duplicated path to the lowest position', () => {
    const index = buildFolderPathIndex([
      { id: 'a', parentId: null, name: 'A', position: 1 },
      { id: 'b2', parentId: 'a', name: 'B', position: 2 },
      { id: 'b1', parentId: 'a', name: 'B', position: 1 },
    ])
    assert.equal(index.get('A > B'), 'b1')
  })

  it('stops on a parent cycle and skips folders whose ancestor is missing', () => {
    const index = buildFolderPathIndex([
      { id: 'x', parentId: 'y', name: 'X' },
      { id: 'y', parentId: 'x', name: 'Y' },
      { id: 'orphan', parentId: 'recycled', name: 'O' },
      { id: 'r', parentId: null, name: 'R' },
    ])
    assert.deepEqual([...index.entries()], [['R', 'r']])
  })

  it('keeps paths an import session already cached', () => {
    const cache = new Map([['A', 'from-session']])
    seedFolderPathCache(cache, [{ id: 'a', parentId: null, name: 'A' }])
    assert.equal(cache.get('A'), 'from-session')
  })
})
