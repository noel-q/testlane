/**
 * BUG-545 (a Testiny rollback crash leaves a recycled plan with no audit row): `recycleImportedPlans` commits a plan's
 * recycle and its `plan.recycled` audit row in one transaction. The audit write is made to fail once (the
 * AuditService module is replaced by a wrapper, hence the module-mocks flag): the plan stays live, and a re-run
 * recycles it with exactly one row.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --experimental-test-module-mocks --import tsx --test services/import-rollback-plan-audit.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it, mock } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('BUG-545: a rollback recycles an imported plan and writes its audit row together', { skip }, () => {
  let plans: typeof import('./TestPlanService')
  let createProject: typeof import('./ProjectService').createProject
  let failNextPlanAudit = false

  before(async () => {
    const real = await import('./AuditService')
    mock.module('./AuditService.ts', {
      namedExports: {
        ...real,
        recordAudit: async (...args: Parameters<typeof real.recordAudit>) => {
          if (failNextPlanAudit && args[0].action === 'plan.recycled') {
            failNextPlanAudit = false
            throw new Error('forced audit write failure (test)')
          }
          return real.recordAudit(...args)
        },
      },
    })
    plans = await import('./TestPlanService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    mock.restoreAll()
    await pool?.end()
  })

  async function planRow(planId: string) {
    const [rows] = await pool!.query('SELECT status, recycled_at FROM test_plans WHERE id = ?', [planId])
    return (rows as Array<{ status: string; recycled_at: Date | null }>)[0]
  }
  async function auditRows(planId: string): Promise<number> {
    const [rows] = await pool!.query("SELECT COUNT(*) n FROM audit_log WHERE entity_id = ? AND action = 'plan.recycled'", [planId])
    return Number((rows as Array<{ n: number }>)[0].n)
  }

  it('leaves the plan live when the audit write fails, and a re-run recycles it with one plan.recycled row', async () => {
    const slug = `spec-bug545-${Date.now().toString(36)}`
    const projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    const planId = (await plans.createPlan({ actorId: SEED_ADMIN_ID, projectId, title: 'Imported plan', caseIds: [] })).id
    const input = { actorId: SEED_ADMIN_ID, projectId, ids: [planId], rollbackJobId: createId() }

    failNextPlanAudit = true
    await assert.rejects(plans.recycleImportedPlans(input), /forced audit write failure/)
    assert.equal(failNextPlanAudit, false, 'the audit write was forced to fail')
    const afterCrash = await planRow(planId)
    assert.equal(afterCrash.recycled_at, null, 'the recycle rolled back with its audit row')
    assert.notEqual(afterCrash.status, 'archived')
    assert.equal(await auditRows(planId), 0)

    const rerun = await plans.recycleImportedPlans(input)
    assert.deepEqual(rerun, { removed: 1, kept: 0 })
    const recycled = await planRow(planId)
    assert.ok(recycled.recycled_at, 'recycled on the re-run')
    assert.equal(recycled.status, 'archived')
    assert.equal(await auditRows(planId), 1, 'exactly one plan.recycled row')

    // A third run finds it recycled and writes nothing more.
    assert.deepEqual(await plans.recycleImportedPlans(input), { removed: 0, kept: 0 })
    assert.equal(await auditRows(planId), 1)
  })
})
