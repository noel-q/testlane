/**
 * WI-186 task-01 D2: Testiny work items as `importWorkItemsBulk` items, and the case links of a `wi_tc_values` read.
 * Shapes from Testiny's CLI names (no real sample yet). Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { testinyIntegrationRefs, testinyWorkItemLinks, testinyWorkItemToImportItem } from './work-items'

const integrations = testinyIntegrationRefs([
  { id: 1, type: 'JIRA_CLOUD', name: 'Jira Cloud', url: 'https://example.atlassian.net/' },
  { id: 2, integration_type: 'jira-server', settings: { base_url: 'https://jira.example.com/jira' } },
  { id: 3, type: 'GITHUB', url: 'https://github.com/example' },
  { id: 4, type: 'JIRA', url: 'javascript:alert(1)' },
  { type: 'JIRA', url: 'https://no-id.example.com' },
])
const users = new Map([
  [11, { name: 'QA Lead', email: 'qa.lead@example.com', testlaneUserId: 'TESTLANEUSER11' }],
  [12, { name: 'Tester', email: 'tester@example.com', testlaneUserId: null }],
])
const ctx = { integrations, users }

describe('Testiny work items (WI-186, task-01)', () => {
  it('reads Jira Cloud and Server integrations, their base URLs, and skips rows without an id or a usable URL', () => {
    assert.deepEqual(integrations.get(1), { jira: true, baseUrl: 'https://example.atlassian.net' })
    assert.deepEqual(integrations.get(2), { jira: true, baseUrl: 'https://jira.example.com/jira' })
    assert.deepEqual(integrations.get(3), { jira: false, baseUrl: 'https://github.com/example' })
    assert.deepEqual(integrations.get(4), { jira: true, baseUrl: null })
    assert.equal(integrations.size, 4)
  })

  it('maps a requirement on Jira Cloud with key, title, status, type, author, date and browse URL', () => {
    const out = testinyWorkItemToImportItem(
      {
        id: 501,
        integration_id: 1,
        workitem_key: 'PRJB-830',
        workitem_summary: 'Sign-in must lock after five tries',
        workitem_status: 'In Progress',
        workitem_type: 'REQUIREMENT',
        workitem_type_name: 'Story',
        created_by: 11,
        created_at: '2026-05-22T01:49:11.853Z',
      },
      ctx,
    )
    assert.deepEqual(out.item, {
      kind: 'requirement',
      externalSource: 'testiny',
      externalId: '501',
      title: 'Sign-in must lock after five tries',
      externalKey: 'PRJB-830',
      externalUrl: 'https://example.atlassian.net/browse/PRJB-830',
      externalStatus: 'In Progress',
      externalType: 'Story',
      createdAt: '2026-05-22T01:49:11.853Z',
      createdBy: 'TESTLANEUSER11',
    })
  })

  it('maps a defect on Jira Server (cached status, no Jira call) and leaves out an unmatched author', () => {
    const out = testinyWorkItemToImportItem(
      { id: 502, integration_id: 2, workitem_key: 'EFS-12', workitem_summary: 'Crash on save', workitem_status: 'Open', type: 'DEFECT', created_by: 12 },
      ctx,
    )
    assert.equal(out.item?.kind, 'defect')
    assert.equal(out.item?.externalUrl, 'https://jira.example.com/jira/browse/EFS-12')
    assert.equal(out.item?.externalStatus, 'Open')
    assert.equal(out.item?.createdBy, undefined)
  })

  it('gives no URL outside Jira or without a site, and keeps a key-only item (the key stands in as title)', () => {
    assert.equal(testinyWorkItemToImportItem({ id: 503, integration_id: 3, workitem_key: 'GH-1', workitem_summary: 'x' }, ctx).item?.externalUrl, undefined)
    assert.equal(testinyWorkItemToImportItem({ id: 504, integration_id: 4, workitem_key: 'J-1', workitem_summary: 'x' }, ctx).item?.externalUrl, undefined)
    assert.equal(testinyWorkItemToImportItem({ id: 505, integration_id: 99, workitem_key: 'J-2' }, ctx).item?.externalUrl, undefined)
    assert.deepEqual(testinyWorkItemToImportItem({ id: 506, workitem_key: 'J-3' }, ctx).item, {
      kind: 'requirement',
      externalSource: 'testiny',
      externalId: '506',
      externalKey: 'J-3',
    })
  })

  it('refuses a work item without id, or with neither key nor title (D5)', () => {
    assert.equal(testinyWorkItemToImportItem({ workitem_key: 'J-1' }, ctx).item, null)
    const out = testinyWorkItemToImportItem({ id: 507, workitem_status: 'Open' }, ctx)
    assert.equal(out.item, null)
    assert.match(out.reason ?? '', /neither a key nor a title/)
  })

  it('cuts values to the columns and drops a bad date', () => {
    const out = testinyWorkItemToImportItem({ id: 508, workitem_key: 'K'.repeat(150), workitem_summary: 'S'.repeat(900), workitem_status: 'T'.repeat(150), created_at: 'not a date' }, ctx)
    assert.equal(out.item?.externalKey?.length, 100)
    assert.equal(out.item?.title?.length, 500)
    assert.equal(out.item?.externalStatus?.length, 100)
    assert.equal(out.item?.createdAt, undefined)
  })

  it('reads link pairs from one or several mapping values, without repeats', () => {
    const links = testinyWorkItemLinks([
      { id: 501, wi_tc_values: { workitem_id: 501, testcase_id: 10001, created_at: '2026-06-01T00:00:00Z' } },
      { id: 501, wi_tc_values: [{ testcase_id: 10002 }, { workitem_id: 501, testcase_id: 10001 }] },
      { id: 502, wi_tc_values: null },
      { wi_tc_values: { testcase_id: 10003 } },
    ])
    assert.deepEqual(links, [
      { workItemId: 501, testCaseId: 10001, createdAt: '2026-06-01T00:00:00Z' },
      { workItemId: 501, testCaseId: 10002 },
    ])
  })
})
