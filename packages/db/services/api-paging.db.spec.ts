/**
 * WI-190 (one pagination style on the public lists) and BUG-433 (the case list said there were more pages on a full
 * last page): `hasMore` and `next` on the case list, the run list and a run's cases, followed the way a script would.
 * Creates its own project, cases and runs and removes them. Writes data, so it runs only on a disposable database
 * (src/testing/disposable-db.ts). Run from packages/db: pnpm test:api-paging-db
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('public list paging: hasMore and next (WI-190, BUG-433)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let read: typeof import('../src/runs/read')
  const stamp = Date.now().toString(36)
  let projectId = ''
  const caseIds: string[] = []
  const runIds: string[] = []

  before(async () => {
    cases = await import('./TestCaseService')
    read = await import('../src/runs/read')
    const { createProject } = await import('./ProjectService')
    const { createRun } = await import('./TestRunService')
    const slug = `spec-paging-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    for (let i = 1; i <= 10; i++) {
      caseIds.push((await cases.createCase({ actorId: SEED_ADMIN_ID, projectId, title: `Paging case ${i}` })).id)
    }
    // Three runs, the first with all ten cases (the run-case page), the others with one.
    for (let i = 1; i <= 3; i++) {
      const run = await createRun({
        projectId,
        createdBy: SEED_ADMIN_ID,
        name: `Paging run ${i}`,
        caseIds: i === 1 ? caseIds : [caseIds[0]],
      })
      runIds.push(run.id)
    }
  })

  after(async () => {
    if (projectId) {
      await pool!.query('DELETE FROM test_runs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    await pool?.end()
  })

  it('BUG-433: 10 cases by 5, page 1 has more (next offset 5), page 2 is the last (next null)', async () => {
    const page1 = await cases.listCases({ actorId: SEED_ADMIN_ID, projectId, limit: 5, offset: 0 })
    assert.equal(page1.cases.length, 5)
    assert.equal(page1.total, 10)
    assert.equal(page1.hasMore, true)
    assert.deepEqual(page1.next, { offset: 5 })
    const page2 = await cases.listCases({ actorId: SEED_ADMIN_ID, projectId, limit: 5, ...page1.next! })
    assert.equal(page2.cases.length, 5)
    assert.equal(page2.hasMore, false)
    assert.equal(page2.next, null)
    const seen = new Set([...page1.cases, ...page2.cases].map((c) => c.id))
    assert.equal(seen.size, 10)
  })

  it('a case list without a limit is the whole list, with no next page', async () => {
    const all = await cases.listCases({ actorId: SEED_ADMIN_ID, projectId })
    assert.equal(all.cases.length, 10)
    assert.equal(all.hasMore, false)
    assert.equal(all.next, null)
  })

  it('runs by 2: page 1 has more and next is the second run’s cursor; following next gives the third run, the last', async () => {
    const page1 = await read.listProjectRunsPage({ actorId: SEED_ADMIN_ID, projectId, limit: 2 })
    assert.equal(page1.runs.length, 2)
    assert.equal(page1.hasMore, true)
    const second = page1.runs[1]!
    assert.deepEqual(page1.next, { before: second.createdAt.toISOString(), beforeId: second.id })
    // The round trip a client makes: the strings in next, parsed back as the route's query schema does.
    const page2 = await read.listProjectRunsPage({
      actorId: SEED_ADMIN_ID,
      projectId,
      limit: 2,
      before: new Date(page1.next!.before),
      beforeId: page1.next!.beforeId,
    })
    assert.equal(page2.runs.length, 1)
    assert.equal(page2.hasMore, false)
    assert.equal(page2.next, null)
    const ids = [...page1.runs, ...page2.runs].map((r) => r.id)
    assert.deepEqual([...ids].sort(), [...runIds].sort(), 'every run exactly once')
  })

  it('a run list page that is exactly the rest has no next page', async () => {
    const page = await read.listProjectRunsPage({ actorId: SEED_ADMIN_ID, projectId, limit: 3 })
    assert.equal(page.runs.length, 3)
    assert.equal(page.hasMore, false)
    assert.equal(page.next, null)
  })

  it('a run’s cases by 7: 7 rows and next offset 7, then the last 3', async () => {
    const page1 = await read.listRunMembershipsPage({ actorId: SEED_ADMIN_ID, projectId, runId: runIds[0]!, limit: 7 })
    assert.equal(page1.memberships.length, 7)
    assert.equal(page1.total, 10)
    assert.equal(page1.hasMore, true)
    assert.deepEqual(page1.next, { offset: 7 })
    const page2 = await read.listRunMembershipsPage({ actorId: SEED_ADMIN_ID, projectId, runId: runIds[0]!, limit: 7, ...page1.next! })
    assert.equal(page2.memberships.length, 3)
    assert.equal(page2.hasMore, false)
    assert.equal(page2.next, null)
  })
})
