/**
 * BUG-273: a background job acts in its own project's org. The drain opens each job's RBAC scope in the
 * `org` mode of the job's project org (`request-scope.ts`), so a Super Admin who switches org after queuing
 * a job (or whose API token queued it while their browser was in another org) no longer fails it, and
 * everyone else is still checked in their home org (an inactive actor still fails).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/job-org.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type JobRow = { status: string; attempts: number; last_error: string | null }

describe('queued jobs run in their project org (BUG-273)', { skip }, () => {
  let jobs: typeof import('./BulkJobService')
  let orgSvc: typeof import('./OrganisationService')
  let scope: typeof import('../src/rbac/request-scope')
  let orgs: TwoOrgs
  let destB: string
  let homeProject: string
  let homeCase: string
  let homeDest: string
  const jobIds: string[] = []
  const stamp = Date.now().toString(36)

  before(async () => {
    jobs = await import('./BulkJobService')
    orgSvc = await import('./OrganisationService')
    scope = await import('../src/rbac/request-scope')
    const cases = await import('./TestCaseService')
    const { createProject } = await import('./ProjectService')
    // Nothing else queued may be claimed by these drains.
    const [queued] = (await pool!.query("SELECT COUNT(*) AS n FROM bulk_jobs WHERE status IN ('queued', 'running')")) as unknown as [Array<{ n: number }>]
    assert.equal(Number(queued[0].n), 0, 'no other job queued or running on this database')
    orgs = await createTwoOrgs(pool!)
    destB = (await cases.createFolder({ actorId: orgs.adminB, projectId: orgs.projectB, name: 'Spec B copy target' })).id
    const slug = `spec-job-org-${stamp}`
    homeProject = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    const homeFolder = (await cases.createFolder({ actorId: SEED_ADMIN_ID, projectId: homeProject, name: 'Home source' })).id
    homeDest = (await cases.createFolder({ actorId: SEED_ADMIN_ID, projectId: homeProject, name: 'Home target' })).id
    homeCase = (await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: homeProject, folderId: homeFolder, title: 'Home case' })).id
    scope.clearRbacTtlCache()
  })

  after(async () => {
    // Restored even when a test fails: the seed Super Admin back in their home org, the B Editor active.
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])
    if (orgs) await pool!.query('UPDATE users SET is_active = 1 WHERE id = ?', [orgs.editorB])
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    scope.clearRbacTtlCache()
    await orgs?.cleanup()
    await pool?.end()
  })

  async function switchTo(orgId: string | null) {
    if (orgId === null) await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])
    else await orgSvc.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId })
    scope.clearRbacTtlCache()
  }

  /** A one-case copy as a queued job (the route queues it at 1,000 cases; the drain runs it the same way). */
  async function queueCopy(actorId: string, projectId: string, caseId: string, folderId: string): Promise<string> {
    const { id } = await jobs.enqueueBulkJob({
      projectId,
      actorId,
      jobType: 'bulk_cases',
      payload: { action: 'copy', preset: 'copy', caseIds: [caseId], folderId },
    })
    jobIds.push(id)
    return id
  }

  /** Drains until the job leaves the queue (a refused job is retried up to BULK_JOB_MAX_ATTEMPTS). */
  async function drainUntilDone(jobId: string, drain: () => Promise<unknown> = () => jobs.drainBulkJobs()): Promise<JobRow> {
    for (let i = 0; i < jobs.BULK_JOB_MAX_ATTEMPTS + 1; i++) {
      await drain()
      const row = await jobRow(jobId)
      if (row.status !== 'queued' && row.status !== 'running') return row
    }
    return jobRow(jobId)
  }

  async function jobRow(jobId: string): Promise<JobRow> {
    const [rows] = (await pool!.query('SELECT status, attempts, last_error FROM bulk_jobs WHERE id = ?', [jobId])) as unknown as [JobRow[]]
    return rows[0]
  }

  it('a Super Admin who queued a copy in org B and switched home still has it succeed', async () => {
    await switchTo(orgs.orgB)
    const id = await queueCopy(SEED_ADMIN_ID, orgs.projectB, orgs.caseB, destB)
    await switchTo(null)
    const row = await drainUntilDone(id)
    assert.deepEqual({ status: row.status, last_error: row.last_error }, { status: 'succeeded', last_error: null })
    assert.equal(row.attempts, 1)
  })

  it("an Editor of org B (who can't switch) has the same job succeed", async () => {
    const id = await queueCopy(orgs.editorB, orgs.projectB, orgs.caseB, destB)
    const row = await drainUntilDone(id)
    assert.deepEqual({ status: row.status, last_error: row.last_error }, { status: 'succeeded', last_error: null })
  })

  it('a job whose actor was made inactive still fails', async () => {
    const id = await queueCopy(orgs.editorB, orgs.projectB, orgs.caseB, destB)
    await pool!.query('UPDATE users SET is_active = 0 WHERE id = ?', [orgs.editorB])
    scope.clearRbacTtlCache()
    try {
      const row = await drainUntilDone(id)
      assert.equal(row.status, 'failed')
      assert.ok(row.last_error, 'the refusal is recorded')
    } finally {
      await pool!.query('UPDATE users SET is_active = 1 WHERE id = ?', [orgs.editorB])
      scope.clearRbacTtlCache()
    }
  })

  it("a drain kicked from a token request's home scope still runs a B job in B", async () => {
    await switchTo(orgs.orgB)
    const id = await queueCopy(SEED_ADMIN_ID, orgs.projectB, orgs.caseB, destB)
    await switchTo(null)
    const row = await drainUntilDone(id, () => scope.runWithRbacScope(() => jobs.drainBulkJobs(), { kind: 'home' }))
    assert.deepEqual({ status: row.status, last_error: row.last_error }, { status: 'succeeded', last_error: null })
  })

  it('a Super Admin switched into B whose token queued a home-org job has it succeed while still in B (BUG-271)', async () => {
    await switchTo(orgs.orgB)
    const id = await queueCopy(SEED_ADMIN_ID, homeProject, homeCase, homeDest)
    const row = await drainUntilDone(id)
    assert.deepEqual({ status: row.status, last_error: row.last_error }, { status: 'succeeded', last_error: null })
    await switchTo(null)
  })

  /**
   * BUG-561: a home-org plan whose `plan_set_cases` job recorded its old cases (`planBefore`), changed the plan part-way
   * and is about to fail for good: its payload has neither `caseIds` nor a stored query, so the dispatch throws, and
   * its attempts are one short of the limit (the claim takes the last). Returns the job, the plan and the old cases.
   */
  async function failingPlanJob(title: string): Promise<{ jobId: string; planId: string; before: string[] }> {
    const plans = await import('./TestPlanService')
    const cases = await import('./TestCaseService')
    const extra = (await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: homeProject, title: `${title} extra` })).id
    const before = [homeCase]
    const plan = await plans.createPlan({ actorId: SEED_ADMIN_ID, projectId: homeProject, title, caseIds: before })
    const { id: jobId } = await jobs.enqueueBulkJob({
      projectId: homeProject,
      actorId: SEED_ADMIN_ID,
      jobType: 'plan_set_cases',
      payload: { planId: plan.id },
    })
    jobIds.push(jobId)
    await pool!.query('UPDATE bulk_jobs SET attempts = ?, progress_payload = CAST(? AS JSON) WHERE id = ?', [
      jobs.BULK_JOB_MAX_ATTEMPTS - 1,
      JSON.stringify({ phase: 'updating', planBefore: { planId: plan.id, caseIds: before } }),
      jobId,
    ])
    // The half-applied change its earlier attempts made.
    await plans.setPlanCases({ actorId: SEED_ADMIN_ID, projectId: homeProject, planId: plan.id, caseIds: [extra], exceptJobId: jobId })
    assert.notDeepEqual(await planCaseIds(plan.id), before)
    return { jobId, planId: plan.id, before }
  }

  async function planCaseIds(planId: string): Promise<string[]> {
    const [rows] = (await pool!.query('SELECT test_case_id FROM test_plan_cases WHERE test_plan_id = ? ORDER BY position', [planId])) as unknown as [
      Array<{ test_case_id: string }>,
    ]
    return rows.map((r) => r.test_case_id)
  }

  it("BUG-561: a switched Super Admin's plan change that fails for good in the drain gets its old cases back", async () => {
    const { jobId, planId, before } = await failingPlanJob(`Spec org undo drain ${stamp}`)
    await switchTo(orgs.orgB)
    try {
      await jobs.drainBulkJobs()
      const row = await jobRow(jobId)
      assert.equal(row.status, 'failed')
      assert.deepEqual(await planCaseIds(planId), before)
    } finally {
      await switchTo(null)
    }
  })

  it('BUG-561: the same job failed by the lease sweep gets its old cases back', async () => {
    const { jobId, planId, before } = await failingPlanJob(`Spec org undo sweep ${stamp}`)
    await pool!.query(
      "UPDATE bulk_jobs SET status = 'running', attempts = ?, locked_by = 'dead-worker', locked_at = NOW() - INTERVAL 11 MINUTE, started_at = NOW() WHERE id = ?",
      [jobs.BULK_JOB_MAX_ATTEMPTS, jobId],
    )
    await switchTo(orgs.orgB)
    try {
      await jobs.drainBulkJobs()
      const row = await jobRow(jobId)
      assert.deepEqual({ status: row.status, last_error: row.last_error }, { status: 'failed', last_error: 'Lease expired while running' })
      assert.deepEqual(await planCaseIds(planId), before)
    } finally {
      await switchTo(null)
    }
  })
})
