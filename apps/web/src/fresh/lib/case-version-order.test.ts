/** BUG-399: the History and Activity tabs' order. Run: pnpm --filter @testlane/web test:case-version-order */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { caseVersionsNewestFirst } from './case-version-order'

describe('caseVersionsNewestFirst (BUG-399)', () => {
  it("keeps the API's newest-first list as it is", () => {
    const api = [
      { id: 'v3', versionNo: 3, editedAt: '2026-11-13T10:00:00.000Z' },
      { id: 'v2', versionNo: 2, editedAt: '2026-11-12T10:00:00.000Z' },
      { id: 'v1', versionNo: 1, editedAt: '2026-06-01T09:00:00.000Z' },
    ]
    assert.deepEqual(caseVersionsNewestFirst(api).map((v) => v.id), ['v3', 'v2', 'v1'])
  })

  it('puts an appended (demo or local-only) version on top', () => {
    const appended = [
      { id: 'old', editedAt: '2026-11-01T10:00:00.000Z' },
      { id: 'mid', editedAt: '2026-11-05T10:00:00.000Z' },
      { id: 'new', editedAt: '2026-11-13T10:00:00.000Z' },
    ]
    assert.deepEqual(caseVersionsNewestFirst(appended).map((v) => v.id), ['new', 'mid', 'old'])
  })

  it('breaks a tie on the version number, sorts an unreadable time last, and leaves the input alone', () => {
    const input = [
      { id: 'bad', versionNo: 9, editedAt: 'not a date' },
      { id: 'a', versionNo: 1, editedAt: '2026-11-13T10:00:00.000Z' },
      { id: 'b', versionNo: 2, editedAt: '2026-11-13T10:00:00.000Z' },
    ]
    assert.deepEqual(caseVersionsNewestFirst(input).map((v) => v.id), ['b', 'a', 'bad'])
    assert.deepEqual(input.map((v) => v.id), ['bad', 'a', 'b'])
  })
})
