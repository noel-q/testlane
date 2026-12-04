/**
 * WI-212: the browser-only demo project's saved-report edit (the `UPDATE_SAVED_REPORT` reducer step and the local
 * branch of `editSavedReport`, both in FreshProvider, are thin wrappers over these helpers).
 * Run: pnpm --filter @testlane/web test:saved-report-local
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SavedReport } from './demo-model'
import { mergeSavedReport, toLocalSavedReportPatch } from './saved-report-local'

const base: SavedReport = {
  id: 'report-1',
  projectId: 'proj-demo',
  name: 'Weekly',
  scopeType: 'project',
  rangeRuns: 6,
  compare: false,
  createdAt: '2026-11-25T00:00:00.000Z',
}

/** What `editSavedReport` does for a demo-project report: convert the dialog's patch, then merge it. */
const editLocally = (existing: SavedReport, patch: Parameters<typeof toLocalSavedReportPatch>[0]) =>
  mergeSavedReport(existing, toLocalSavedReportPatch(patch))

describe('demo-project saved report edit (WI-212)', () => {
  it('changes scope, range, Compare and description in one edit, keeping id, project and creation time', () => {
    const edited = editLocally(base, {
      description: '  Plan view  ',
      scopeType: 'plan',
      scopeId: 'plan-7',
      rangeRuns: 12,
      compare: true,
    })
    assert.deepEqual(edited, {
      ...base,
      description: 'Plan view',
      scopeType: 'plan',
      scopeId: 'plan-7',
      rangeRuns: 12,
      compare: true,
    })
  })

  it('a project scope drops the old plan or run id', () => {
    const onRun: SavedReport = { ...base, scopeType: 'run', scopeId: 'run-3' }
    const edited = editLocally(onRun, { scopeType: 'project', scopeId: null })
    assert.equal(edited.scopeType, 'project')
    assert.equal('scopeId' in edited, false)
  })

  it('a scope id without its scope type is ignored, so the saved scope stays as it is', () => {
    const onRun: SavedReport = { ...base, scopeType: 'run', scopeId: 'run-3' }
    const edited = editLocally(onRun, { scopeId: 'run-9', name: 'Renamed' })
    assert.equal(edited.scopeId, 'run-3')
    assert.equal(edited.name, 'Renamed')
  })

  it('an empty or null description removes it; a blank name keeps the old one', () => {
    const described: SavedReport = { ...base, description: 'Old' }
    assert.equal('description' in editLocally(described, { description: '' }), false)
    assert.equal('description' in editLocally(described, { description: null }), false)
    assert.equal(editLocally(described, { name: '   ' }).name, 'Weekly')
  })

  it('drops Share with project (the demo project has no one to share with)', () => {
    const local = toLocalSavedReportPatch({ isShared: true, name: 'X' })
    assert.equal('isShared' in local, false)
    assert.equal(editLocally(base, { isShared: true }).isShared, undefined)
  })

  it('rename through the reducer step trims the name and leaves the rest unchanged', () => {
    const described: SavedReport = { ...base, description: 'Keep me' }
    assert.deepEqual(mergeSavedReport(described, { name: '  Monthly  ' }), { ...described, name: 'Monthly' })
  })
})
