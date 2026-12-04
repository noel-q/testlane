/**
 * N-BUG-15: a plan made from explicit case ids (API, importer) has no stored query (null or []). Re-resolving it
 * (a scheduled fire, the resolve route, a plan_set_cases job with resolveStoredQuery, Create run) keeps its cases
 * untouched; a plan with a stored query still re-resolves from it. Creates its own project and cases and removes them.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/plan-id-only-cases.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('a plan with no stored query keeps its cases when re-resolved (N-BUG-15)', { skip }, () => {
  let plans: typeof import('./TestPlanService')
  let schedules: typeof import('./ScheduledRunService')
  let createCase: typeof import('./TestCaseService').createCase
  const stamp = Date.now().toString(36)
  let projectId = ''
  const caseIds: string[] = []
  const A = SEED_ADMIN_ID

  const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
    ((await pool!.query(sql, args)) as unknown as [T[]])[0]
  const n = async (sql: string, args: unknown[] = []) => Number(Object.values((await q(sql, args))[0]!)[0])
  const planCaseIds = async (planId: string) =>
    (await q<{ id: string }>('SELECT test_case_id AS id FROM test_plan_cases WHERE test_plan_id = ? ORDER BY position', [planId])).map(
      (r) => r.id,
    )
  const casesSetRows = (planId: string) =>
    n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND action = 'plan.cases_set'", [planId])

  before(async () => {
    plans = await import('./TestPlanService')
    schedules = await import('./ScheduledRunService')
    createCase = (await import('./TestCaseService')).createCase
    const { createProject } = await import('./ProjectService')
    const slug = `spec-idonly-${stamp}`
    projectId = (await createProject({ actorId: A, orgId: SEED_ORG_ID, slug, name: slug })).id
    for (let i = 1; i <= 4; i++) caseIds.push((await createCase({ actorId: A, projectId, title: `Id-only case ${i}` })).id)
  })

  after(async () => {
    if (projectId) {
      await pool!.query('DELETE FROM bulk_jobs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM scheduled_runs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_runs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_plans WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    await pool?.end()
  })

  const variants: Array<[string, import('../schema').TestQueryDefinition[] | undefined]> = [
    ['null', undefined],
    ['[]', []],
  ]
  for (const [label, queryDefinition] of variants) {
    it(`an id-only plan (query ${label}) keeps its cases through persistResolvedPlanCases, with no plan.cases_set row`, async () => {
      const ids = caseIds.slice(0, 3)
      const plan = await plans.createPlan({ actorId: A, projectId, title: `Id-only ${label}`, caseIds: ids, queryDefinition })
      const [stored] = await q<{ qd: unknown }>('SELECT query_definition AS qd FROM test_plans WHERE id = ?', [plan.id])
      if (label === 'null') assert.equal(stored!.qd, null)
      else assert.deepEqual(stored!.qd, [])

      const summary = await plans.persistResolvedPlanCases(A, projectId, plan.id)
      assert.equal(summary.caseCount, 3)
      assert.deepEqual(await planCaseIds(plan.id), ids)
      assert.equal(await casesSetRows(plan.id), 0, 'the resolve writes no plan.cases_set row')
    })

    it(`countResolvedPlanCases answers an id-only plan's size (query ${label})`, async () => {
      const plan = await plans.createPlan({ actorId: A, projectId, title: `Id-only count ${label}`, caseIds: caseIds.slice(0, 3), queryDefinition })
      assert.equal(await plans.countResolvedPlanCases(A, projectId, plan.id), 3)
    })
  }

  it('a plan with a stored query still re-resolves from it (a newly matching case joins)', async () => {
    const tag = `idonly-match-${stamp}`
    const queryDefinition = [
      { id: 'q1', title: 'By title', type: 'condition' as const, conditions: [{ field: 'title' as const, operator: 'contains' as const, value: tag }] },
    ]
    const first = await createCase({ actorId: A, projectId, title: `${tag} one` })
    const plan = await plans.createPlan({ actorId: A, projectId, title: 'Query plan', queryDefinition })
    assert.deepEqual(await planCaseIds(plan.id), [first.id])

    const second = await createCase({ actorId: A, projectId, title: `${tag} two` })
    assert.equal(await plans.countResolvedPlanCases(A, projectId, plan.id), 2)
    const summary = await plans.persistResolvedPlanCases(A, projectId, plan.id)
    assert.equal(summary.caseCount, 2)
    assert.deepEqual(new Set(await planCaseIds(plan.id)), new Set([first.id, second.id]))
  })

  it('spawnClaimedScheduledRun on an id-only plan creates a run with all its cases', async () => {
    const ids = caseIds.slice(0, 3)
    const plan = await plans.createPlan({ actorId: A, projectId, title: 'Id-only scheduled', caseIds: ids })
    const schedule = await schedules.createScheduledRun({
      actorId: A,
      projectId,
      testPlanId: plan.id,
      name: 'Id-only schedule',
      cadence: 'once',
      nextFireAt: new Date(Date.now() + 86_400_000),
    })
    const spawned = await schedules.spawnClaimedScheduledRun(
      {
        scheduleId: schedule.id,
        projectId,
        testPlanId: plan.id,
        createdBy: A,
        name: 'Id-only schedule',
        defaultAssignee: null,
        slot: new Date(),
        nextFireAt: null,
      },
      'browser',
    )
    assert.equal(spawned, true)
    const [run] = await q<{ id: string }>('SELECT id FROM test_runs WHERE project_id = ? AND test_plan_id = ?', [projectId, plan.id])
    assert.ok(run, 'a run was created')
    assert.equal(await n('SELECT COUNT(*) FROM test_run_cases WHERE test_run_id = ?', [run.id]), 3)
    assert.deepEqual(await planCaseIds(plan.id), ids, 'the plan keeps its cases')
    assert.equal(
      await n("SELECT COUNT(*) FROM audit_log WHERE entity_id = ? AND action = 'schedule.fire_failed'", [schedule.id]),
      0,
    )
  })
})
