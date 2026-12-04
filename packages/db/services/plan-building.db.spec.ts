/**
 * F1/FU-1 (tasks 03 and 04): a plan created at scale is written hidden and built by a plan_set_cases job (`building: true`). While it
 * builds it is in no list, the Archived view or the Recycle Bin, and every read and write answers PLAN_BUILDING; the
 * job's own case writes pass (`exceptJobId`); finishBuildingPlan shows it with one `plan.created` row;
 * discardBuildingPlan removes it and its case rows. While a plan_set_cases job changes an existing plan's cases, every
 * write to it and run creation from it answers JOB_IN_PROGRESS (reads stay open, the job's own calls pass), and a
 * job that fails for good puts the recorded cases back in order. Jobs are queued with `ready: false`, so a running server's drain
 * never claims them. Creates its own project and cases and removes them. Writes data, so it runs only on a disposable
 * database (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/plan-building.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('a plan built hidden by its job (F1/FU-1)', { skip }, () => {
  let plans: typeof import('./TestPlanService')
  let runs: typeof import('./TestRunService')
  let jobs: typeof import('./BulkJobService')
  let schedules: typeof import('./ScheduledRunService')
  const stamp = Date.now().toString(36)
  let projectId = ''
  const caseIds: string[] = []
  const A = SEED_ADMIN_ID

  const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
    ((await pool!.query(sql, args)) as unknown as [T[]])[0]
  const code = (expected: string) => (err: unknown) => {
    assert.equal((err as { code?: string }).code, expected, (err as Error).message)
    return true
  }
  const building = (fn: () => Promise<unknown>) => assert.rejects(fn, code('PLAN_BUILDING'))

  async function createBuilding(
    title: string,
    extra: Partial<import('./TestPlanService').CreatePlanInput> = {},
  ): Promise<import('./TestPlanService').CreateBuildingPlanResult> {
    return plans.createBuildingPlan({ actorId: A, projectId, title, caseIds: caseIds.slice(0, 3), ...extra }, (tx, planId, fields) =>
      jobs.enqueueBulkJob(
        { projectId, actorId: A, jobType: 'plan_set_cases', ready: false, payload: { planId, ...fields } as Record<string, unknown> },
        tx,
      ),
    )
  }
  const queued = (r: import('./TestPlanService').CreateBuildingPlanResult) => {
    assert.equal(r.kind, 'queued')
    return r as Extract<typeof r, { kind: 'queued' }>
  }
  const inLists = async (planId: string) => ({
    active: (await plans.listPlans(A, projectId)).plans.some((p) => p.id === planId),
    archived: (await plans.listPlans(A, projectId, { archived: true })).plans.some((p) => p.id === planId),
    bin: (await plans.listPlansInRecycleBin(projectId)).some((r) => r.entityId === planId),
  })

  before(async () => {
    plans = await import('./TestPlanService')
    runs = await import('./TestRunService')
    jobs = await import('./BulkJobService')
    schedules = await import('./ScheduledRunService')
    const { createProject } = await import('./ProjectService')
    const { createCase } = await import('./TestCaseService')
    const slug = `spec-planbuild-${stamp}`
    projectId = (await createProject({ actorId: A, orgId: SEED_ORG_ID, slug, name: slug })).id
    for (let i = 1; i <= 4; i++) caseIds.push((await createCase({ actorId: A, projectId, title: `Building case ${i}` })).id)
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

  it('a building plan is in no list and every read and write answers PLAN_BUILDING', async () => {
    const { planId, planRef, jobId } = queued(await createBuilding('Building plan'))
    const [row] = await q<{ status: string; rec: number; recycled_by: string | null }>(
      'SELECT status, recycled_at IS NOT NULL rec, recycled_by FROM test_plans WHERE id = ?',
      [planId],
    )
    assert.deepEqual({ ...row }, { status: 'archived', rec: 1, recycled_by: null })
    assert.deepEqual(await inLists(planId), { active: false, archived: false, bin: false })
    assert.equal((await plans.listPlans(A, projectId, { planRef })).plans.length, 0)
    // No cases and no audit row yet; the job holds the payload.
    assert.equal((await q('SELECT id FROM test_plan_cases WHERE test_plan_id = ?', [planId])).length, 0)
    assert.equal((await q("SELECT id FROM audit_log WHERE entity_id = ? AND action = 'plan.created'", [planId])).length, 0)
    const [job] = await q<{ building: string }>(
      "SELECT JSON_UNQUOTE(JSON_EXTRACT(payload, '$.building')) building FROM bulk_jobs WHERE id = ?",
      [jobId],
    )
    assert.equal(job?.building, 'true')

    const ref = { actorId: A, projectId, planId }
    await building(() => plans.getPlan(A, projectId, planId))
    await building(() => plans.getPlanSummary(A, projectId, planId))
    await building(() => plans.listPlanCaseIds(A, projectId, planId))
    await building(() => plans.updatePlan({ ...ref, patch: { title: 'Renamed' } }))
    await building(() => plans.archivePlan(ref))
    await building(() => plans.unarchivePlan(ref))
    await building(() => plans.recyclePlan(ref))
    await building(() => plans.restorePlan(ref))
    await building(() => plans.purgePlanNow(A, projectId, planId))
    await building(() => plans.assertCanEditPlanCases(A, projectId, planId))
    await building(() => plans.setPlanCases({ ...ref, caseIds: [caseIds[0]!] }))
    await building(() => plans.persistResolvedPlanCases(A, projectId, planId))
    await building(() => plans.countResolvedPlanCases(A, projectId, planId))
    await building(() => runs.countCreateRunCases({ projectId, testPlanId: planId }))
    await building(() => runs.createRun({ projectId, createdBy: A, name: 'From a building plan', testPlanId: planId }))
    await building(() =>
      schedules.createScheduledRun({ actorId: A, projectId, testPlanId: planId, name: 'S', cadence: 'once', nextFireAt: new Date(Date.now() + 86_400_000) }),
    )
    // Another job's id doesn't let a write through.
    const other = await jobs.enqueueBulkJob({ projectId, actorId: A, jobType: 'plan_set_cases', ready: false, payload: { planId: 'not-this-plan', caseIds: [] } })
    await building(() => plans.setPlanCases({ ...ref, caseIds: [caseIds[0]!], exceptJobId: other.id }))
  })

  it("the job's own case writes pass; finishBuildingPlan shows the plan with one plan.created row", async () => {
    const { planId, planRef, jobId } = queued(await createBuilding('Finished plan'))
    await plans.setPlanCases({ actorId: A, projectId, planId, caseIds: caseIds.slice(0, 3), exceptJobId: jobId })
    // Still hidden until the job's last step, and its first cases are no "cases changed" row.
    assert.deepEqual(await inLists(planId), { active: false, archived: false, bin: false })
    assert.equal((await q("SELECT id FROM audit_log WHERE entity_id = ? AND action = 'plan.cases_set'", [planId])).length, 0)

    await plans.finishBuildingPlan({ projectId, planId, actorId: A })
    await plans.finishBuildingPlan({ projectId, planId, actorId: A }) // a retry after it committed: no second row
    assert.deepEqual(await inLists(planId), { active: true, archived: false, bin: false })
    const detail = await plans.getPlan(A, projectId, planId)
    assert.equal(detail.status, 'draft')
    assert.equal(detail.planRef, planRef)
    assert.deepEqual(detail.cases.map((c) => c.testCaseId), caseIds.slice(0, 3))
    const created = await q<{ new_value: { caseCount: number } }>(
      "SELECT new_value FROM audit_log WHERE entity_id = ? AND action = 'plan.created'",
      [planId],
    )
    assert.equal(created.length, 1)
    assert.equal(created[0]!.new_value.caseCount, 3)
    // A shown plan is no longer discarded.
    assert.equal(await plans.discardBuildingPlan(projectId, planId), false)
  })

  it('discardBuildingPlan removes a building plan and its case rows', async () => {
    const { planId, jobId } = queued(await createBuilding('Discarded plan'))
    await plans.setPlanCases({ actorId: A, projectId, planId, caseIds: caseIds.slice(0, 2), exceptJobId: jobId })
    assert.equal((await q('SELECT id FROM test_plan_cases WHERE test_plan_id = ?', [planId])).length, 2)
    assert.equal(await plans.discardBuildingPlan(projectId, planId), true)
    assert.equal((await q('SELECT id FROM test_plans WHERE id = ?', [planId])).length, 0)
    assert.equal((await q('SELECT id FROM test_plan_cases WHERE test_plan_id = ?', [planId])).length, 0)
  })

  it('a building plan whose job row is gone stays out of the bin and never restores', async () => {
    const { planId, jobId } = queued(await createBuilding('Orphaned plan'))
    await pool!.query('DELETE FROM bulk_jobs WHERE id = ?', [jobId])
    assert.equal((await plans.listPlansInRecycleBin(projectId)).some((r) => r.entityId === planId), false)
    await building(() => plans.restorePlan({ actorId: A, projectId, planId }))
  })

  it('a plan a person recycled is still in the bin and restores', async () => {
    const made = await plans.createPlan({ actorId: A, projectId, title: 'Recycled by a person', caseIds: [caseIds[0]!] })
    await plans.recyclePlan({ actorId: A, projectId, planId: made.id })
    assert.equal((await plans.listPlansInRecycleBin(projectId)).some((r) => r.entityId === made.id), true)
    await plans.restorePlan({ actorId: A, projectId, planId: made.id })
    assert.equal((await plans.getPlanSummary(A, projectId, made.id)).status, 'draft')
  })

  it('an import re-send of a building plan answers with the same job and makes no second plan', async () => {
    const ext = { externalSource: 'testiny', externalId: `TP-${stamp}` }
    const first = queued(await createBuilding('Imported plan', ext))
    const again = await createBuilding('Imported plan', ext)
    assert.equal(again.kind, 'building')
    const resend = again as Extract<typeof again, { kind: 'building' }>
    assert.equal(resend.planId, first.planId)
    assert.equal(resend.job?.id, first.jobId)
    assert.equal((await q('SELECT id FROM test_plans WHERE project_id = ? AND external_id = ?', [projectId, ext.externalId])).length, 1)
    // Once it is shown, a re-send gets the plan back (200), as createPlan's.
    await plans.setPlanCases({ actorId: A, projectId, planId: first.planId, caseIds: caseIds.slice(0, 3), exceptJobId: first.jobId })
    await plans.finishBuildingPlan({ projectId, planId: first.planId, actorId: A, importSupplied: ['externalSource', 'externalId'] })
    const shown = await createBuilding('Imported plan', ext)
    assert.equal(shown.kind, 'existing')
    const [created] = await q<{ metadata: { source?: string; externalId?: string } }>(
      "SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'plan.created'",
      [first.planId],
    )
    assert.equal(created?.metadata.source, 'import')
    assert.equal(created?.metadata.externalId, ext.externalId)
  })

  describe('a plan job holds its plan (task-04)', () => {
    const held = (fn: () => Promise<unknown>) => assert.rejects(fn, code('JOB_IN_PROGRESS'))
    async function heldJob(planId: string, status = 'queued', progress?: unknown): Promise<string> {
      const job = await jobs.enqueueBulkJob({ projectId, actorId: A, jobType: 'plan_set_cases', ready: false, payload: { planId, caseIds: caseIds.slice(0, 2) } })
      await pool!.query('UPDATE bulk_jobs SET status = ?, progress_payload = ? WHERE id = ?', [status, progress ? JSON.stringify(progress) : null, job.id])
      return job.id
    }
    const end = (id: string, status = 'succeeded') => pool!.query('UPDATE bulk_jobs SET status = ? WHERE id = ?', [status, id])

    it('a held plan refuses writes and run creation with JOB_IN_PROGRESS; reads stay open; its job passes', async () => {
      const plan = await plans.createPlan({ actorId: A, projectId, title: 'Held plan', caseIds: caseIds.slice(0, 3) })
      const other = await plans.createPlan({ actorId: A, projectId, title: 'Not held', caseIds: [caseIds[0]!] })
      const jobId = await heldJob(plan.id, 'running')
      try {
        const ref = { actorId: A, projectId, planId: plan.id }
        await held(() => plans.updatePlan({ ...ref, patch: { title: 'Renamed while held' } }))
        await held(() => plans.setPlanCases({ ...ref, caseIds: [caseIds[3]!] }))
        await held(() => plans.persistResolvedPlanCases(A, projectId, plan.id))
        await held(() => plans.archivePlan(ref))
        await held(() => plans.recyclePlan(ref))
        await held(() => runs.createRun({ projectId, createdBy: A, name: 'From a held plan', testPlanId: plan.id }))
        await held(() => runs.countCreateRunCases({ projectId, testPlanId: plan.id }))
        await held(() =>
          schedules.createScheduledRun({ actorId: A, projectId, testPlanId: plan.id, name: 'S', cadence: 'once', nextFireAt: new Date(Date.now() + 86_400_000) }),
        )
        // Reads stay open.
        assert.equal((await plans.getPlan(A, projectId, plan.id)).cases.length, 3)
        assert.equal((await plans.listPlans(A, projectId)).plans.some((p) => p.id === plan.id), true)
        // The job's own call passes.
        const done = await plans.setPlanCases({ ...ref, caseIds: caseIds.slice(1, 4), exceptJobId: jobId })
        assert.equal(done.caseCount, 3)
        // A job on another plan doesn't hold this one.
        await plans.updatePlan({ actorId: A, projectId, planId: other.id, patch: { title: 'Free to rename' } })
      } finally {
        await end(jobId)
      }
      // Once the job ends, everything works again.
      await plans.updatePlan({ actorId: A, projectId, planId: plan.id, patch: { title: 'Renamed after' } })
    })

    it('a building plan held by its job answers PLAN_BUILDING, not JOB_IN_PROGRESS', async () => {
      const { planId } = queued(await createBuilding('Building and held'))
      await building(() => plans.updatePlan({ actorId: A, projectId, planId, patch: { title: 'x' } }))
      await building(() => runs.createRun({ projectId, createdBy: A, name: 'x', testPlanId: planId }))
    })

    it('a job that fails for good puts the recorded cases back in order', async () => {
      const before = [caseIds[2]!, caseIds[0]!, caseIds[1]!]
      const plan = await plans.createPlan({ actorId: A, projectId, title: 'Undo plan', caseIds: before })
      // The job's first attempt recorded `before`, then changed the plan part-way and failed for good.
      const jobId = await heldJob(plan.id, 'running', { phase: 'updating', planBefore: { planId: plan.id, caseIds: before } })
      await plans.setPlanCases({ actorId: A, projectId, planId: plan.id, caseIds: [caseIds[3]!, caseIds[1]!], exceptJobId: jobId })
      await end(jobId, 'failed')
      await jobs.undoFailedPlanCaseChangesForTests([jobId])
      const ordered = await q<{ test_case_id: string }>('SELECT test_case_id FROM test_plan_cases WHERE test_plan_id = ? ORDER BY position', [plan.id])
      assert.deepEqual(ordered.map((r) => r.test_case_id), before)
      // A succeeded job, or one without a baseline, is left alone.
      const noBaseline = await heldJob(plan.id, 'failed')
      await jobs.undoFailedPlanCaseChangesForTests([noBaseline])
      assert.deepEqual((await q<{ test_case_id: string }>('SELECT test_case_id FROM test_plan_cases WHERE test_plan_id = ? ORDER BY position', [plan.id])).map((r) => r.test_case_id), before)
    })

    it("the job poll never carries a plan job's baseline", async () => {
      const plan = await plans.createPlan({ actorId: A, projectId, title: 'Poll plan', caseIds: [caseIds[0]!] })
      const jobId = await heldJob(plan.id, 'running', { phase: 'updating', planBefore: { planId: plan.id, caseIds: [caseIds[0]!] } })
      try {
        const view = await jobs.getBulkJob(jobId, A)
        assert.equal(view.progressPayload?.phase, 'updating')
        assert.equal('planBefore' in (view.progressPayload ?? {}), false)
      } finally {
        await end(jobId)
      }
    })
  })
})
