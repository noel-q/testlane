/**
 * The Jira snapshot overlay and BUG-191's change check, with WI-154's two cached fields.
 * Run: pnpm --filter @testlane/web test:jira-hydrate
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyJiraSnapshot, normaliseJiraUpdated, snapshotCachePatchIfChanged } from './jira-snapshot'
import type { JiraIssueSummary } from './types'

const stored = {
  id: 'R1',
  title: 'Users must log in',
  description: null,
  externalKey: 'JM-149',
  externalUrl: 'https://example.atlassian.net/browse/JM-149',
  externalSummary: 'Users must log in',
  externalStatus: 'In Progress',
  externalType: 'Task',
  externalPriority: 'Medium',
  externalAssignee: null,
  externalStatusCategory: null as string | null,
  externalTypeLevel: null as number | null,
}

const issue: JiraIssueSummary = {
  id: '1',
  key: 'JM-149',
  summary: 'Users must log in',
  status: 'In Progress',
  browseUrl: 'https://example.atlassian.net/browse/JM-149',
  issueType: 'Task',
  priority: 'Medium',
  statusCategory: 'indeterminate',
  issueTypeLevel: 0,
}

describe('applyJiraSnapshot (WI-154)', () => {
  it("carries Jira's status category and type level", () => {
    const row = applyJiraSnapshot(stored, issue)
    assert.equal(row.externalStatusCategory, 'indeterminate')
    assert.equal(row.externalTypeLevel, 0)
  })

  it("writes null when Jira sends none, and keeps the stored row when Jira didn't answer for it", () => {
    const row = applyJiraSnapshot({ ...stored, externalStatusCategory: 'done', externalTypeLevel: 1 }, { ...issue, statusCategory: undefined, issueTypeLevel: undefined })
    assert.equal(row.externalStatusCategory, null)
    assert.equal(row.externalTypeLevel, null)
    const kept = applyJiraSnapshot({ ...stored, externalStatusCategory: 'done', externalTypeLevel: 1 }, undefined)
    assert.equal(kept.externalStatusCategory, 'done')
    assert.equal(kept.externalTypeLevel, 1)
  })
})

describe('snapshotCachePatchIfChanged (BUG-191, WI-154)', () => {
  it('a stored null category against indeterminate gives a patch carrying both fields', () => {
    const patch = snapshotCachePatchIfChanged(stored, applyJiraSnapshot(stored, issue))
    assert.ok(patch)
    assert.equal(patch.externalStatusCategory, 'indeterminate')
    assert.equal(patch.externalTypeLevel, 0)
  })

  it('equal values give null, so a second load writes nothing', () => {
    const filled = { ...stored, externalStatusCategory: 'indeterminate', externalTypeLevel: 0 }
    assert.equal(snapshotCachePatchIfChanged(filled, applyJiraSnapshot(filled, issue)), null)
  })

  it('a level that changed gives a patch; level 0 against a stored 0 does not', () => {
    const filled = { ...stored, externalStatusCategory: 'indeterminate', externalTypeLevel: 0 }
    assert.ok(snapshotCachePatchIfChanged(filled, applyJiraSnapshot(filled, { ...issue, issueTypeLevel: -1 })))
    assert.equal(snapshotCachePatchIfChanged(filled, applyJiraSnapshot(filled, { ...issue, issueTypeLevel: 0 })), null)
  })
})

describe("Jira's updated, live only (BUG-387)", () => {
  it('normalises Jira\'s +0000 form to ISO', () => {
    assert.equal(normaliseJiraUpdated('2026-11-04T10:15:30.000+0000'), '2026-11-04T10:15:30.000Z')
    assert.equal(normaliseJiraUpdated('2026-11-04T12:15:30.000+0200'), '2026-11-04T10:15:30.000Z')
  })

  it('missing, empty and unparsable give null', () => {
    assert.equal(normaliseJiraUpdated(undefined), null)
    assert.equal(normaliseJiraUpdated(null), null)
    assert.equal(normaliseJiraUpdated(''), null)
    assert.equal(normaliseJiraUpdated('   '), null)
    assert.equal(normaliseJiraUpdated('not a date'), null)
  })

  it('the overlay carries it, and gives null when Jira had no issue for the row', () => {
    assert.equal(applyJiraSnapshot(stored, { ...issue, updated: '2026-11-04T10:15:30.000+0000' }).externalUpdatedAt, '2026-11-04T10:15:30.000Z')
    assert.equal(applyJiraSnapshot(stored, { ...issue, updated: undefined }).externalUpdatedAt, null)
    assert.equal(applyJiraSnapshot(stored, undefined).externalUpdatedAt, null)
  })

  it('a row whose only difference is updated is not written again (BUG-191)', () => {
    const filled = { ...stored, externalStatusCategory: 'indeterminate', externalTypeLevel: 0 }
    const first = applyJiraSnapshot(filled, { ...issue, updated: '2026-11-01T09:00:00.000+0000' })
    const later = applyJiraSnapshot(filled, { ...issue, updated: '2026-11-04T10:15:30.000+0000' })
    assert.notEqual(first.externalUpdatedAt, later.externalUpdatedAt)
    assert.equal(snapshotCachePatchIfChanged(filled, later), null)
    assert.ok(!('externalUpdatedAt' in (snapshotCachePatchIfChanged(stored, later) ?? {})), 'never part of the cache patch')
  })
})
