/**
 * BUG-576 — the Audit Trail's Entity cell: which name `realAuditEntryToRow` shows, and when it links.
 * Run: pnpm --filter @testlane/web test:audit-labels
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AUDIT_REF_FALLBACK, realAuditEntryToRow, type RealAuditEntry } from './audit-client'

function entry(over: Partial<RealAuditEntry>): RealAuditEntry {
  return {
    id: '01AUDIT0000000000000000001',
    projectId: '01PROJECT00000000000000001',
    entityType: 'test_run',
    entityId: '01ENTITY000000000000000001',
    action: 'run.cases_added',
    actorId: '01ACTOR0000000000000000001',
    actorName: 'Ada',
    actorIsActive: true,
    oldValue: null,
    newValue: null,
    metadata: null,
    createdAt: '2026-11-16T12:00:00.000Z',
    projectKey: 'DP',
    ...over,
  }
}

describe('the fallback text never links (BUG-576)', () => {
  it('a test run row with nothing to name it reads "this item" with no link', () => {
    const row = realAuditEntryToRow(entry({}), { projectKey: 'DP' })
    assert.equal(row.entityRef, AUDIT_REF_FALLBACK)
    assert.equal(row.entityRef, 'this item')
    assert.equal(row.entityHref, null)
  })

  it('a test run row with its ref still links to the run', () => {
    const row = realAuditEntryToRow(entry({ metadata: { runRef: 'RUN-0003' } }), { projectKey: 'DP' })
    assert.equal(row.entityRef, 'RUN-0003')
    assert.equal(row.entityHref, '/DP/testruns/tr/RUN-0003')
  })

  it('test case and plan rows with nothing to name them have no link either', () => {
    for (const entityType of ['test_case', 'test_plan']) {
      const row = realAuditEntryToRow(entry({ entityType, action: 'case_comment.created' }), { projectKey: 'DP' })
      assert.equal(row.entityRef, 'this item')
      assert.equal(row.entityHref, null)
    }
  })
})

describe('the Entity cell reads the server label and metadata names (BUG-576)', () => {
  const label = { ref: 'TC-1001', title: 'RUN-0003 · Log in' }

  it('a payload ref wins over the server label', () => {
    const row = realAuditEntryToRow(
      entry({ entityType: 'test_case', action: 'case.updated', newValue: { caseRef: 'TC-7' }, entityLabel: label }),
      { projectKey: 'DP' },
    )
    assert.equal(row.entityRef, 'TC-7')
  })

  it("the server label wins over the page's labels and over the fallback", () => {
    const options = {
      projectKey: 'DP',
      labelsByEntity: { test_run_case: { '01ENTITY000000000000000001': { ref: 'PAGE-REF', title: 'Page title' } } },
    }
    const row = realAuditEntryToRow(entry({ entityType: 'test_run_case', action: 'attachment.created', entityLabel: label }), options)
    assert.equal(row.entityRef, 'TC-1001')
    assert.notEqual(row.entityRef, 'this item')
    // The page's title still comes before the server's (task-02's title order); the ref is the server's.
    assert.equal(row.entityTitle, 'Page title')
    const bare = realAuditEntryToRow(entry({ entityType: 'test_run_case', action: 'attachment.created', entityLabel: label }), { projectKey: 'DP' })
    assert.equal(bare.entityTitle, 'RUN-0003 · Log in')
  })

  it('metadata.name names an api_key.revoked row', () => {
    const row = realAuditEntryToRow(
      entry({ entityType: 'api_key', action: 'api_key.revoked', projectId: null, projectKey: null, metadata: { name: 'CI key' } }),
    )
    assert.equal(row.entityRef, 'CI key')
    assert.equal(row.entityHref, null)
  })

  it('metadata.title is read, and gives no link', () => {
    const row = realAuditEntryToRow(entry({ entityType: 'test_run', action: 'run.something', metadata: { title: 'Nightly' } }), { projectKey: 'DP' })
    assert.equal(row.entityRef, 'Nightly')
    assert.equal(row.entityHref, null)
  })

  it('import.testiny_started shows the Testiny project name, unlinked', () => {
    const row = realAuditEntryToRow(
      entry({ entityType: 'test_case', action: 'import.testiny_started', metadata: { testinyProjectName: 'Stub Project' } }),
      { projectKey: 'DP' },
    )
    assert.equal(row.entityRef, 'Stub Project')
    assert.equal(row.entityHref, null)
    // Only that action reads it.
    const other = realAuditEntryToRow(entry({ entityType: 'test_case', action: 'case.updated', metadata: { testinyProjectName: 'Stub Project' } }), { projectKey: 'DP' })
    assert.equal(other.entityRef, 'this item')
  })

  it('a row with nothing still reads "this item"', () => {
    const row = realAuditEntryToRow(entry({ entityType: 'folder', action: 'folder.updated', entityLabel: null }), { projectKey: 'DP' })
    assert.equal(row.entityRef, 'this item')
    assert.equal(row.entityTitle, null)
  })

  it("the label's title shows only when it differs from the ref", () => {
    const same = realAuditEntryToRow(entry({ entityType: 'folder', action: 'folder.updated', entityLabel: { ref: 'Smoke', title: 'Smoke' } }), { projectKey: 'DP' })
    assert.equal(same.entityRef, 'Smoke')
    assert.equal(same.entityTitle, null)
    const differs = realAuditEntryToRow(entry({ entityType: 'test_case', action: 'attachment.created', entityLabel: { ref: 'TC-1', title: 'Login' } }), { projectKey: 'DP' })
    assert.equal(differs.entityTitle, 'Login')
    assert.equal(differs.entityHref, '/DP/testcases/tc/1')
  })
})
