/**
 * Unit tests for the bulk import summary (WI-99).
 * Run: node --import tsx --test src/import/bulk-result.spec.ts (from packages/db)
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { summarize, type BulkItemResult } from './bulk-result'

describe('summarize', () => {
  it('counts each status and the errors', () => {
    const items: BulkItemResult[] = [
      { index: 0, status: 'created', id: 'a', caseRef: 'TC-1' },
      { index: 1, status: 'error', code: 'FOLDER_NOT_FOUND', message: 'Folder not found.' },
      { index: 2, status: 'created', id: 'b' },
      { index: 3, status: 'updated', id: 'c' },
      { index: 4, status: 'existing', id: 'd' },
      { index: 5, status: 'error', code: 'INTERNAL', message: 'boom' },
    ]
    const summary = summarize(items)
    assert.deepEqual(
      { total: summary.total, created: summary.created, updated: summary.updated, existing: summary.existing, errors: summary.errors },
      { total: 6, created: 2, updated: 1, existing: 1, errors: 2 },
    )
  })

  it('keeps items in index order whatever order they arrive in', () => {
    const summary = summarize([
      { index: 2, status: 'created' },
      { index: 0, status: 'updated' },
      { index: 1, status: 'error', code: 'X' },
    ])
    assert.deepEqual(summary.items.map((item) => item.index), [0, 1, 2])
  })

  it('summarizes an empty list as zeros', () => {
    assert.deepEqual(summarize([]), { total: 0, created: 0, updated: 0, existing: 0, errors: 0, items: [] })
  })
})
