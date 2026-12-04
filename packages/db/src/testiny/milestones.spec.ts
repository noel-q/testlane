/**
 * WI-187 task-02: Testiny milestones as `createMilestone` input. Shapes from Testiny's docs and CLI, and (BUG-478) the
 * Testiny 1.31. Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { testinyMilestoneToInput } from './milestones'

const users = new Map([[11, { name: 'QA Lead', email: 'qa.lead@example.com', testlaneUserId: 'TESTLANEUSER11' }]])

describe('Testiny milestones (WI-187, task-02)', () => {
  it('maps title, due date, author and date; the start date is the first line of the description', () => {
    assert.deepEqual(
      testinyMilestoneToInput(
        { id: 61, title: 'Release 11.0', description: 'Go-live', start_date: '2026-11-01', due_date: '2026-12-01T00:00:00.000Z', created_by: 11, created_at: '2026-10-01T10:00:00Z', status: 'OPEN' },
        { users, richText: 'full' },
      ),
      {
        title: 'Release 11.0',
        externalSource: 'testiny',
        externalId: '61',
        description: 'Starts 2026-11-01.\n\nGo-live',
        dueDate: '2026-12-01',
        createdBy: 'TESTLANEUSER11',
        createdAt: '2026-10-01T10:00:00.000Z',
      },
    )
  })

  it('takes a name when there is no title, leaves out what is missing, and refuses one without an id', () => {
    assert.deepEqual(testinyMilestoneToInput({ id: 62, name: 'Sprint 4', created_by: 99, due_date: 'later' }, { users, richText: 'full' }), {
      title: 'Sprint 4',
      externalSource: 'testiny',
      externalId: '62',
    })
    assert.equal(testinyMilestoneToInput({ id: 63 }, { users, richText: 'full' })?.title, 'Testiny milestone 63')
    assert.equal(testinyMilestoneToInput({ title: 'x' }, { users, richText: 'full' }), null)
  })

  it("BUG-478: a self-hosted Testiny 1.31 shape (start_at, stop_at) gives the due date and the Starts line, by the UTC day", () => {
    // As My Demo Project's milestone 67 reads on a self-hosted Testiny 1.31 (task-04, 2026-11-13).
    const real = {
      id: 67,
      title: 'Release v2.1',
      tags: [],
      created_at: '2026-05-27T19:09:30.670Z',
      created_by: 11,
      is_closed: false,
      parent_id: 0,
      start_at: '2026-05-26T22:56:43.545Z',
      stop_at: '2026-07-01T22:56:43.545Z',
      description: JSON.stringify({ v: 1, t: 'slate', c: [{ t: 'p', children: [{ text: 'Regression Tests & Staging Review' }] }] }),
    }
    assert.deepEqual(testinyMilestoneToInput(real, { users, richText: 'full' }), {
      title: 'Release v2.1',
      externalSource: 'testiny',
      externalId: '67',
      description: 'Starts 2026-05-26.\n\nRegression Tests & Staging Review',
      dueDate: '2026-07-01',
      createdBy: 'TESTLANEUSER11',
      createdAt: '2026-05-27T19:09:30.670Z',
    })
  })

  it('BUG-478: with both names present, start_at and stop_at win over start_date and due_date', () => {
    const both = testinyMilestoneToInput(
      { id: 68, title: 'Release v2.2', start_at: '2026-06-21T22:56:43.545Z', stop_at: '2026-07-16T22:56:43.545Z', start_date: '2026-01-01', due_date: '2026-02-01' },
      { users, richText: 'full' },
    )
    assert.equal(both?.dueDate, '2026-07-16')
    assert.equal(both?.description, 'Starts 2026-06-21.')
  })
})
