/**
 * WI-187 task-01: Testiny test plans as `createPlan` input. Shapes from Testiny's CLI names (no real sample yet).
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { testinyDay, testinyPlanCaseIds, testinyPlanQuery, testinyPlanToInput } from './plans'

const users = new Map([
  [11, { name: 'QA Lead', email: 'qa.lead@example.com', testlaneUserId: 'TESTLANEUSER11' }],
  [12, { name: 'Tester', email: 'tester@example.com', testlaneUserId: null }],
])
const slate = (text: string) => JSON.stringify({ t: 'slate', v: 1, c: [{ t: 'p', children: [{ text, bold: true }] }] })

describe('Testiny test plans (WI-187, task-01)', () => {
  it('maps title, rich description, matched author and dates', () => {
    const input = testinyPlanToInput(
      { id: 31, title: '  Release   11.0 regression ', description: slate('Before go-live'), created_by: 11, created_at: '2026-04-01T08:00:00Z', modified_at: '2026-04-03T09:30:00Z' },
      { users, richText: 'full' },
    )
    assert.deepEqual(input, {
      title: 'Release 11.0 regression',
      externalSource: 'testiny',
      externalId: '31',
      description: '**Before go-live**',
      createdBy: 'TESTLANEUSER11',
      createdAt: '2026-04-01T08:00:00.000Z',
      updatedAt: '2026-04-03T09:30:00.000Z',
    })
  })

  it('leaves out an unmatched author, names an untitled plan, and refuses one without an id', () => {
    const input = testinyPlanToInput({ id: 32, title: '', created_by: 12 }, { users, richText: 'full' })
    assert.equal(input?.title, 'Testiny plan 32')
    assert.equal(input?.createdBy, undefined)
    assert.equal(testinyPlanToInput({ title: 'x' }, { users, richText: 'full' }), null)
  })

  it('a query plan keeps its query under "Testiny query" after the description (D3), never as a query definition', () => {
    const plan = { id: 33, title: 'Smoke', description: 'Daily', query: { priority: { op: 'in', value: [1, 2] } } }
    const query = testinyPlanQuery(plan)
    assert.equal(query, '{"priority":{"op":"in","value":[1,2]}}')
    const input = testinyPlanToInput(plan, { users, richText: 'full', query })!
    assert.equal(input.description, 'Daily\n\nTestiny query: {"priority":{"op":"in","value":[1,2]}}')
    assert.ok(!('queryDefinition' in input))
  })

  it('reads a query from any of its names; a static plan has none', () => {
    assert.equal(testinyPlanQuery({ id: 1, query_text: 'priority = 1' }), 'priority = 1')
    assert.equal(testinyPlanQuery({ id: 1, conditions: [] }), null)
    assert.equal(testinyPlanQuery({ id: 1, filter: {} }), null)
    assert.equal(testinyPlanQuery({ id: 1 }), null)
    assert.equal(testinyPlanQuery({ id: 1, is_dynamic: true }), '(the query was not returned)')
  })

  it("orders a plan's cases by the mapping's sort_index, then as read, without repeats", () => {
    const ids = testinyPlanCaseIds(31, [
      { id: 5, testcase_testplan_values: { testcase_id: 5, testplan_id: 31, sort_index: 20 } },
      { id: 3, testcase_testplan_values: { testcase_id: 3, testplan_id: 31, sort_index: -4 } },
      { id: 9, testcase_testplan_values: [{ testcase_id: 9, testplan_id: 77, sort_index: -100 }, { testcase_id: 9, testplan_id: 31, sort_index: 20 }] },
      { id: 3 },
      { id: 4 },
    ])
    assert.deepEqual(ids, [3, 4, 5, 9])
  })

  it('reads YYYY-MM-DD from a date or a date-time', () => {
    assert.equal(testinyDay('2026-12-01'), '2026-12-01')
    assert.equal(testinyDay('2026-12-01T23:00:00.000Z'), '2026-12-01')
    assert.equal(testinyDay('soon'), undefined)
  })
})
