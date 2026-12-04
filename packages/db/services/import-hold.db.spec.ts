/**
 * BUG-473 (D3): while a Testiny import is queued or running, and while its rollback runs, the test plans and milestones
 * that import created refuse every change with 409 JOB_IN_PROGRESS; reads stay open. A job passes only the hold it
 * places itself (`exceptJobId`); a plan_set_cases job on the plan still passes the plan-job hold (building-hidden-plans'
 * rule), never the import's. The jobs here are bulk_jobs rows written by hand with their `import_created_entities` rows.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test --test-concurrency=1 services/import-hold.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('BUG-473: a running Testiny import holds the plans and milestones it created', { skip }, () => {
  let plans: typeof import('./TestPlanService')
  let ms: typeof import('./MilestoneService')
  let runs: typeof import('./TestRunService')
  let cases: typeof import('./TestCaseService')
  let createProject: typeof import('./ProjectService').createProject
  const jobIds: string[] = []
  const stamp = Date.now().toString(36)
  const A = SEED_ADMIN_ID

  const held = (fn: () => Promise<unknown>, why?: string) =>
    assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === 'JOB_IN_PROGRESS', why)

  before(async () => {
    plans = await import('./TestPlanService')
    ms = await import('./MilestoneService')
    runs = await import('./TestRunService')
    cases = await import('./TestCaseService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    // Hand-written jobs are never left active: a drain in a later spec file must not pick them up.
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-hold-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    return (await createProject({ actorId: A, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  /** A bulk_jobs row held by no drain (locked by 'qa'), as job-guard.db.spec.ts writes them. */
  async function job(projectId: string, jobType: string, payload: Record<string, unknown>, status = 'running'): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, progress_payload, status, ready, attempts, locked_at, locked_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, NOW(), 'qa')`,
      [id, projectId, A, jobType, JSON.stringify(payload), JSON.stringify({ phase: 'plans' }), status],
    )
    jobIds.push(id)
    return id
  }
  const setStatus = (id: string, status: string) =>
    pool!.query(`UPDATE bulk_jobs SET status = ?, finished_at = IF(? IN ('succeeded', 'failed'), NOW(), NULL) WHERE id = ?`, [status, status, id])

  async function testinyImport(projectId: string, created: { plan?: string[]; milestone?: string[] }, status = 'running'): Promise<string> {
    const id = await job(projectId, 'import_run', { importId: `hold-${createId()}`, source: 'testiny', totalRows: 0 }, status)
    for (const kind of ['plan', 'milestone'] as const) {
      for (const entityId of created[kind] ?? []) {
        await pool!.query('INSERT INTO import_created_entities (job_id, kind, entity_id) VALUES (?, ?, ?)', [id, kind, entityId])
      }
    }
    return id
  }

  async function fixture(tag: string) {
    const projectId = await newProject(tag)
    const caseId = (await cases.createCase({ actorId: A, projectId, title: `Case ${tag}` })).id
    const planId = (await plans.createPlan({ actorId: A, projectId, title: `Imported plan ${tag}`, caseIds: [caseId] })).id
    const otherPlanId = (await plans.createPlan({ actorId: A, projectId, title: `Native plan ${tag}`, caseIds: [caseId] })).id
    const milestoneId = (await ms.createMilestone({ actorId: A, projectId, title: `Imported milestone ${tag}` })).id
    return { projectId, caseId, planId, otherPlanId, milestoneId }
  }

  /** Every person's action the hold refuses, on this plan and milestone. */
  async function allRefused(f: Awaited<ReturnType<typeof fixture>>) {
    const { projectId, caseId, planId, milestoneId } = f
    await held(() => plans.updatePlan({ actorId: A, projectId, planId, patch: { title: 'Renamed' } }), 'updatePlan')
    await held(() => plans.setPlanCases({ actorId: A, projectId, planId, caseIds: [caseId] }), 'setPlanCases')
    await held(() => plans.archivePlan({ actorId: A, projectId, planId }), 'archivePlan')
    await held(() => plans.recyclePlan({ actorId: A, projectId, planId }), 'recyclePlan')
    await held(() => runs.createRun({ projectId, testPlanId: planId, createdBy: A }), 'createRun from the plan')
    await held(() => ms.updateMilestone({ actorId: A, projectId, milestoneId, patch: { title: 'Renamed' } }), 'updateMilestone')
    await held(() => ms.deleteMilestone({ actorId: A, projectId, milestoneId }), 'deleteMilestone')
    // Reads stay open.
    assert.equal((await plans.getPlan(A, projectId, planId)).id, planId)
    assert.ok((await ms.listMilestones({ actorId: A, projectId })).milestones.some((m) => m.id === milestoneId))
  }

  /** Every one of those actions succeeds (the last ones remove the plan and milestone). */
  async function allPass(f: Awaited<ReturnType<typeof fixture>>) {
    const { projectId, caseId, planId, milestoneId } = f
    await plans.updatePlan({ actorId: A, projectId, planId, patch: { title: 'Renamed' } })
    await plans.setPlanCases({ actorId: A, projectId, planId, caseIds: [caseId] })
    await runs.createRun({ projectId, testPlanId: planId, createdBy: A })
    await plans.archivePlan({ actorId: A, projectId, planId })
    await plans.recyclePlan({ actorId: A, projectId, planId })
    await ms.updateMilestone({ actorId: A, projectId, milestoneId, patch: { title: 'Renamed' } })
    await ms.deleteMilestone({ actorId: A, projectId, milestoneId })
  }

  it('a running Testiny import refuses changes to its created plan and milestone; reads still answer', async () => {
    const f = await fixture('running')
    await testinyImport(f.projectId, { plan: [f.planId], milestone: [f.milestoneId] })
    await allRefused(f)
  })

  it('queued between slices it still holds; completed, and failed, it holds nothing', async () => {
    for (const end of ['succeeded', 'failed']) {
      const f = await fixture(`queued-${end}`)
      const importJob = await testinyImport(f.projectId, { plan: [f.planId], milestone: [f.milestoneId] }, 'queued')
      await allRefused(f)
      await setStatus(importJob, end)
      await allPass(f)
    }
  })

  it('a plan in the same project the import did not create is not held', async () => {
    const f = await fixture('native')
    await testinyImport(f.projectId, { plan: [f.planId] })
    await plans.updatePlan({ actorId: A, projectId: f.projectId, planId: f.otherPlanId, patch: { title: 'Free' } })
    await plans.setPlanCases({ actorId: A, projectId: f.projectId, planId: f.otherPlanId, caseIds: [f.caseId] })
  })

  it("the import job's own setPlanCases on a plan it created passes (exceptJobId)", async () => {
    const f = await fixture('own')
    const importJob = await testinyImport(f.projectId, { plan: [f.planId] })
    await plans.setPlanCases({ actorId: A, projectId: f.projectId, planId: f.planId, caseIds: [f.caseId], exceptJobId: importJob })
  })

  it("scoping: an import's id never passes a plan_set_cases job's hold; a second plan job still does", async () => {
    const f = await fixture('scoping')
    const creator = await testinyImport(f.projectId, { plan: [f.planId] }, 'succeeded')
    const stranger = await testinyImport(f.projectId, {}, 'succeeded')
    const planJob = await job(f.projectId, 'plan_set_cases', { planId: f.planId, caseIds: [f.caseId] })
    try {
      await held(() => plans.setPlanCases({ actorId: A, projectId: f.projectId, planId: f.planId, caseIds: [f.caseId], exceptJobId: creator }), 'the import that created the plan')
      await held(() => plans.setPlanCases({ actorId: A, projectId: f.projectId, planId: f.planId, caseIds: [f.caseId], exceptJobId: stranger }), 'an import that did not')
      const secondPlanJob = await job(f.projectId, 'plan_set_cases', { planId: f.planId, caseIds: [f.caseId] }, 'queued')
      await plans.setPlanCases({ actorId: A, projectId: f.projectId, planId: f.planId, caseIds: [f.caseId], exceptJobId: secondPlanJob })
      await setStatus(secondPlanJob, 'succeeded')
    } finally {
      await setStatus(planJob, 'succeeded')
    }
  })

  it('scoping: import B never passes the hold import A places on the plan A created', async () => {
    const f = await fixture('two-imports')
    await testinyImport(f.projectId, { plan: [f.planId], milestone: [f.milestoneId] })
    const importB = await testinyImport(f.projectId, {})
    await held(() => plans.setPlanCases({ actorId: A, projectId: f.projectId, planId: f.planId, caseIds: [f.caseId], exceptJobId: importB }))
    const { assertMilestoneNotHeld } = await import('../src/bulk-jobs/job-guard')
    await held(() => assertMilestoneNotHeld(f.milestoneId, { exceptJobId: importB }))
  })

  it("a running rollback holds the import's plan and milestone against a person; its own recycle and delete pass, and a plan job's plan is kept", async () => {
    const f = await fixture('rollback')
    const heldPlanId = (await plans.createPlan({ actorId: A, projectId: f.projectId, title: 'Imported, then a plan job', caseIds: [f.caseId] })).id
    const importJob = await testinyImport(f.projectId, { plan: [f.planId, heldPlanId], milestone: [f.milestoneId] }, 'succeeded')
    const rollback = await job(f.projectId, 'import_rollback', { importId: 'x', scope: 'cases', createdCaseIds: [], createdFolderIds: [], importJobId: importJob })
    await allRefused(f)
    // A person's plan job on the second plan, started before the rollback (it would be refused now).
    const planJob = await job(f.projectId, 'plan_set_cases', { planId: heldPlanId, caseIds: [f.caseId] })
    try {
      const base = { actorId: A, projectId: f.projectId, rollbackJobId: rollback }
      const recycled = await plans.recycleImportedPlans({ ...base, ids: [f.planId, heldPlanId] })
      const deleted = await ms.deleteImportedMilestones({ ...base, ids: [f.milestoneId] })
      console.log(`BUG-473 rollback's own: ${JSON.stringify({ recycled, deleted })}`)
      assert.deepEqual(recycled, { removed: 1, kept: 1 }, 'its own hold passed; the plan job holds the other')
      assert.deepEqual(deleted, { removed: 1, kept: 0 })
      const [row] = (await pool!.query('SELECT recycled_at FROM test_plans WHERE id = ?', [heldPlanId]))[0] as Array<{ recycled_at: Date | null }>
      assert.equal(row!.recycled_at, null)
    } finally {
      await setStatus(planJob, 'succeeded')
      await setStatus(rollback, 'succeeded')
    }
  })
})
