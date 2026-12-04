/**
 * BUG-466 part 2 (D1): rolling back a Testiny import also removes the test plans, milestones, requirements and defects
 * it created (plans to the Recycle Bin, the rest deleted), keeps any that something outside the import uses, and never
 * touches what it matched or reused. The import jobs here are rows written by hand with their `import_created_entities`
 * rows (or, for a job from before migration 0091, the progress lists), so no Testiny is needed.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test --test-concurrency=1 services/import-rollback-entities.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type Counts = {
  recycledPlanCount?: number
  deletedMilestoneCount?: number
  deletedRequirementCount?: number
  deletedDefectCount?: number
  keptCreatedCount?: number
}

describe('BUG-466 part 2: a Testiny import rollback removes the plans, milestones and work items it created', { skip }, () => {
  let jobs: typeof import('./BulkJobService')
  let plans: typeof import('./TestPlanService')
  let ms: typeof import('./MilestoneService')
  let workItems: typeof import('./ImportWorkItemService')
  let cases: typeof import('./TestCaseService')
  let runs: typeof import('./TestRunService')
  let createProject: typeof import('./ProjectService').createProject
  const jobIds: string[] = []
  const stamp = Date.now().toString(36)

  async function rows<T>(sql: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(sql, params)
    return result as T[]
  }
  async function count(sql: string, params: unknown[]): Promise<number> {
    return Number((await rows<{ n: number }>(sql, params))[0]!.n)
  }

  before(async () => {
    jobs = await import('./BulkJobService')
    plans = await import('./TestPlanService')
    ms = await import('./MilestoneService')
    workItems = await import('./ImportWorkItemService')
    cases = await import('./TestCaseService')
    runs = await import('./TestRunService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-rbe-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  /** A bulk_jobs row written by hand (as job-guard.db.spec.ts does), held by no worker unless `status` is running. */
  async function job(input: { projectId: string; jobType: string; payload: Record<string, unknown>; progress?: Record<string, unknown>; status?: string }): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, progress_payload, status, ready, attempts, locked_at, locked_by, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, NOW(), 'qa', ?)`,
      [
        id,
        input.projectId,
        SEED_ADMIN_ID,
        input.jobType,
        JSON.stringify(input.payload),
        input.progress ? JSON.stringify(input.progress) : null,
        input.status ?? 'succeeded',
        (input.status ?? 'succeeded') === 'succeeded' ? new Date() : null,
      ],
    )
    jobIds.push(id)
    return id
  }

  /** A finished Testiny import job with these created ids as table rows (or, `legacy`, as progress lists). */
  async function importJob(
    projectId: string,
    created: { plan?: string[]; milestone?: string[]; requirement?: string[]; defect?: string[] },
    opts: { legacy?: boolean; progress?: Record<string, unknown> } = {},
  ): Promise<{ id: string; importId: string }> {
    const importId = `rbe-${createId()}`
    const progress: Record<string, unknown> = { phase: 'done', ...(opts.progress ?? {}) }
    if (opts.legacy) {
      progress.createdPlanIds = created.plan ?? []
      progress.createdMilestoneIds = created.milestone ?? []
      progress.createdRequirementIds = created.requirement ?? []
      progress.createdDefectIds = created.defect ?? []
    }
    const id = await job({ projectId, jobType: 'import_run', payload: { importId, source: 'testiny', totalRows: 0 }, progress })
    if (!opts.legacy) {
      for (const kind of ['plan', 'milestone', 'requirement', 'defect'] as const) {
        for (const entityId of created[kind] ?? []) {
          await pool!.query('INSERT INTO import_created_entities (job_id, kind, entity_id) VALUES (?, ?, ?)', [id, kind, entityId])
        }
      }
    }
    return { id, importId }
  }

  async function rollBack(
    projectId: string,
    imported: { id: string; importId: string },
    createdCaseIds: string[],
    scope: 'cases' | 'cases_and_folders' = 'cases',
  ): Promise<{ id: string; status: string; p: Counts; error: string | null }> {
    const queued = await jobs.enqueueBulkJob({
      projectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_rollback',
      payload: { importId: imported.importId, scope, createdCaseIds, createdFolderIds: [], createdFieldIds: [], importJobId: imported.id },
    })
    jobIds.push(queued.id)
    return drained(queued.id)
  }

  async function drained(jobId: string) {
    for (let i = 0; i < 10; i++) {
      await jobs.drainBulkJobs({ limit: 20 })
      const [row] = await rows<{ status: string; p: Counts; last_error: string | null }>('SELECT status, progress_payload p, last_error FROM bulk_jobs WHERE id = ?', [jobId])
      if (row!.status === 'succeeded' || row!.status === 'failed') return { id: jobId, status: row!.status, p: row!.p, error: row!.last_error }
    }
    throw new Error('the rollback never finished')
  }

  const counts = (p: Counts) => [p.recycledPlanCount, p.deletedMilestoneCount, p.deletedRequirementCount, p.deletedDefectCount, p.keptCreatedCount]

  async function plan(projectId: string, title: string, externalId?: string, caseIds: string[] = []): Promise<string> {
    return (await plans.createPlan({ actorId: SEED_ADMIN_ID, projectId, title, caseIds, ...(externalId ? { externalSource: 'testiny', externalId } : {}) })).id
  }
  async function milestone(projectId: string, title: string, externalId?: string): Promise<string> {
    return (await ms.createMilestone({ actorId: SEED_ADMIN_ID, projectId, title, ...(externalId ? { externalSource: 'testiny', externalId } : {}) })).id
  }
  async function workItem(projectId: string, kind: 'requirement' | 'defect', externalId: string, externalKey: string, externalSource = 'testiny'): Promise<string> {
    const result = await workItems.importWorkItemsBulk({ actorId: SEED_ADMIN_ID, projectId, items: [{ kind, externalSource, externalId, externalKey, title: externalKey }] })
    return result.items[0]!.id!
  }
  async function testCase(projectId: string, title: string): Promise<string> {
    return (await cases.createCase({ actorId: SEED_ADMIN_ID, projectId, title })).id
  }
  async function link(table: 'case_requirements' | 'case_defects', caseId: string, itemId: string): Promise<void> {
    const column = table === 'case_requirements' ? 'requirement_id' : 'defect_id'
    await pool!.query(`INSERT INTO ${table} (id, test_case_id, ${column}) VALUES (?, ?, ?)`, [createId(), caseId, itemId])
  }
  const exists = (table: string, id: string) => count(`SELECT COUNT(*) n FROM ${table} WHERE id = ?`, [id])

  // Shared by the first and the re-run spec.
  const first = { projectId: '', rollbackId: '', created: { plan: [] as string[], milestone: [] as string[], requirement: [] as string[], defect: [] as string[] } }

  it('recycles the 2 created plans and deletes the 2 milestones, 2 requirements and 2 defects; matched, reused and earlier ones stay', async () => {
    const projectId = await newProject('main')
    first.projectId = projectId
    // What the project held before this import, or what it matched: a plan matched by its Testiny id, a native
    // requirement reused by its Jira key, a milestone an earlier import made.
    const matchedPlan = await plan(projectId, 'Matched plan', '500')
    const nativeRequirement = await workItem(projectId, 'requirement', 'n-1', `NAT-${stamp}`, 'spec-native')
    const earlierMilestone = await milestone(projectId, 'Earlier milestone', '700')
    const importCase = await testCase(projectId, 'Imported case')
    first.created = {
      plan: [await plan(projectId, 'Plan A', '501', [importCase]), await plan(projectId, 'Plan B', '502')],
      milestone: [await milestone(projectId, 'Milestone A', '701'), await milestone(projectId, 'Milestone B', '702')],
      requirement: [await workItem(projectId, 'requirement', '901', `REQ-A-${stamp}`), await workItem(projectId, 'requirement', '902', `REQ-B-${stamp}`)],
      defect: [await workItem(projectId, 'defect', '903', `DEF-A-${stamp}`), await workItem(projectId, 'defect', '904', `DEF-B-${stamp}`)],
    }
    // Links to the import's own case go with the items (FK cascade); the reused requirement is linked to it too.
    await link('case_requirements', importCase, first.created.requirement[0]!)
    await link('case_defects', importCase, first.created.defect[0]!)
    await link('case_requirements', importCase, nativeRequirement)
    const imported = await importJob(projectId, first.created)

    const done = await rollBack(projectId, imported, [importCase])
    first.rollbackId = done.id
    console.log(`BUG-466 rollback: ${JSON.stringify({ status: done.status, counts: counts(done.p) })}`)
    assert.equal(done.status, 'succeeded', done.error ?? '')
    assert.deepEqual(counts(done.p), [2, 2, 2, 2, 0])

    for (const id of first.created.plan) {
      const [row] = await rows<{ status: string; recycled_at: Date | null; recycled_by: string | null; status_before_recycle: string | null }>(
        'SELECT status, recycled_at, recycled_by, status_before_recycle FROM test_plans WHERE id = ?',
        [id],
      )
      assert.ok(row!.recycled_at, 'in the Recycle Bin')
      assert.equal(row!.recycled_by, SEED_ADMIN_ID)
      assert.equal(row!.status_before_recycle, 'draft', 'restorable to its old status (a new plan is a draft)')
    }
    for (const id of first.created.milestone) assert.equal(await exists('milestones', id), 0)
    for (const id of first.created.requirement) assert.equal(await exists('requirements', id), 0)
    for (const id of first.created.defect) assert.equal(await exists('defects', id), 0)
    assert.equal(await count('SELECT COUNT(*) n FROM case_requirements WHERE test_case_id = ? AND requirement_id = ?', [importCase, nativeRequirement]), 1, 'the reused requirement keeps its link')
    assert.equal(await count('SELECT COUNT(*) n FROM case_defects WHERE test_case_id = ?', [importCase]), 0, 'the created defect took its link with it')

    // Untouched: the matched plan, the reused requirement, the earlier milestone.
    const [matched] = await rows<{ recycled_at: Date | null }>('SELECT recycled_at FROM test_plans WHERE id = ?', [matchedPlan])
    assert.equal(matched!.recycled_at, null)
    assert.equal(await exists('requirements', nativeRequirement), 1)
    assert.equal(await exists('milestones', earlierMilestone), 1)

    // One audit row per removed item, with the rollback's actor.
    const audit = await rows<{ action: string; n: number }>(
      `SELECT action, COUNT(*) n FROM audit_log WHERE actor_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.importRollbackJobId')) = ? GROUP BY action ORDER BY action`,
      [SEED_ADMIN_ID, done.id],
    )
    console.log(`BUG-466 audit: ${JSON.stringify(audit.map((a) => [a.action, Number(a.n)]))}`)
    assert.deepEqual(audit.map((a) => [a.action, Number(a.n)]), [['defect.deleted', 2], ['milestone.deleted', 2], ['plan.recycled', 2], ['requirement.deleted', 2]])

    // Restorable: the Recycle Bin's Restore brings a plan back as it was.
    await plans.restorePlan({ actorId: SEED_ADMIN_ID, projectId, planId: first.created.plan[0]! })
    const [restored] = await rows<{ status: string; recycled_at: Date | null; n: number }>(
      'SELECT p.status, p.recycled_at, (SELECT COUNT(*) FROM test_plan_cases c WHERE c.test_plan_id = p.id) n FROM test_plans p WHERE p.id = ?',
      [first.created.plan[0]!],
    )
    assert.deepEqual([restored!.status, restored!.recycled_at, Number(restored!.n)], ['draft', null, 1])
  })

  it('run again after a crash (progress reset), the same rollback succeeds and removes nothing more', async () => {
    assert.ok(first.rollbackId, 'needs the previous spec')
    // The restored plan goes back with this re-run: the job re-reads what is still there.
    await pool!.query(
      `UPDATE bulk_jobs SET status = 'queued', progress_payload = NULL, attempts = 0, locked_at = NULL, locked_by = NULL, finished_at = NULL, last_error = NULL WHERE id = ?`,
      [first.rollbackId],
    )
    const again = await drained(first.rollbackId)
    console.log(`BUG-466 re-run: ${JSON.stringify({ status: again.status, counts: counts(again.p) })}`)
    assert.equal(again.status, 'succeeded', again.error ?? '')
    assert.deepEqual(counts(again.p), [1, 0, 0, 0, 0], 'only the plan restored in between; nothing else was left')
    await pool!.query(
      `UPDATE bulk_jobs SET status = 'queued', progress_payload = NULL, attempts = 0, locked_at = NULL, locked_by = NULL, finished_at = NULL, last_error = NULL WHERE id = ?`,
      [first.rollbackId],
    )
    const third = await drained(first.rollbackId)
    assert.equal(third.status, 'succeeded', third.error ?? '')
    assert.deepEqual(counts(third.p), [0, 0, 0, 0, 0])
  })

  it('keeps a created milestone a run uses, a requirement linked to a case the import did not make and a defect linked to a run result', async () => {
    const projectId = await newProject('kept')
    const importCase = await testCase(projectId, 'Imported case')
    const ownCase = await testCase(projectId, "Someone's own case")
    const usedMilestone = await milestone(projectId, 'Used milestone', '711')
    const linkedRequirement = await workItem(projectId, 'requirement', '911', `REQ-K-${stamp}`)
    const resultDefect = await workItem(projectId, 'defect', '913', `DEF-K-${stamp}`)
    // A person's run in the milestone, with a result linked to the defect (unlinked since: still history).
    const run = await runs.createRun({ projectId, createdBy: SEED_ADMIN_ID, caseIds: [ownCase] })
    await pool!.query('UPDATE test_runs SET milestone_id = ? WHERE id = ?', [usedMilestone, run.id])
    const [runCase] = await rows<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ? LIMIT 1', [run.id])
    await pool!.query('INSERT INTO run_defect_links (id, test_run_case_id, defect_ref, defect_id, unlinked_at) VALUES (?, ?, ?, ?, NOW())', [createId(), runCase!.id, 'DEF-K', resultDefect])
    await link('case_requirements', importCase, linkedRequirement)
    await link('case_requirements', ownCase, linkedRequirement)
    const imported = await importJob(projectId, { milestone: [usedMilestone], requirement: [linkedRequirement], defect: [resultDefect] })

    const done = await rollBack(projectId, imported, [importCase], 'cases_and_folders')
    console.log(`BUG-466 kept: ${JSON.stringify({ status: done.status, counts: counts(done.p) })}`)
    assert.equal(done.status, 'succeeded', done.error ?? '')
    assert.deepEqual(counts(done.p), [0, 0, 0, 0, 3])
    assert.equal(await exists('milestones', usedMilestone), 1)
    assert.equal(await exists('requirements', linkedRequirement), 1)
    assert.equal(await exists('defects', resultDefect), 1)
    const [runRow] = await rows<{ milestone_id: string | null }>('SELECT milestone_id FROM test_runs WHERE id = ?', [run.id])
    assert.equal(runRow!.milestone_id, usedMilestone, 'the run keeps its milestone')
    assert.equal(await count('SELECT COUNT(*) n FROM case_requirements WHERE requirement_id = ?', [linkedRequirement]), 2, 'both links kept')
    assert.equal(await count('SELECT COUNT(*) n FROM run_defect_links WHERE defect_id = ?', [resultDefect]), 1)
  })

  it('keeps and counts a created plan another active job holds; the rollback completes', async () => {
    const projectId = await newProject('held')
    const heldPlan = await plan(projectId, 'Held plan', '521')
    const freePlan = await plan(projectId, 'Free plan', '522')
    const holder = await job({ projectId, jobType: 'plan_set_cases', payload: { planId: heldPlan, caseIds: [] }, status: 'running' })
    try {
      const imported = await importJob(projectId, { plan: [heldPlan, freePlan] })
      const done = await rollBack(projectId, imported, [])
      console.log(`BUG-466 held: ${JSON.stringify({ status: done.status, counts: counts(done.p) })}`)
      assert.equal(done.status, 'succeeded', done.error ?? '')
      assert.deepEqual(counts(done.p), [1, 0, 0, 0, 1])
      const [held] = await rows<{ recycled_at: Date | null }>('SELECT recycled_at FROM test_plans WHERE id = ?', [heldPlan])
      assert.equal(held!.recycled_at, null, 'not recycled over the job')
    } finally {
      await pool!.query(`UPDATE bulk_jobs SET status = 'failed', finished_at = NOW() WHERE id = ?`, [holder])
    }
  })

  it('rolls back an import job finished before migration 0091 (the four lists in its progress, no table rows) the same way', async () => {
    const projectId = await newProject('legacy')
    const created = {
      plan: [await plan(projectId, 'Legacy plan', '531')],
      milestone: [await milestone(projectId, 'Legacy milestone', '731')],
      requirement: [await workItem(projectId, 'requirement', '931', `REQ-L-${stamp}`)],
      defect: [await workItem(projectId, 'defect', '933', `DEF-L-${stamp}`)],
    }
    const imported = await importJob(projectId, created, { legacy: true })
    assert.equal(await count('SELECT COUNT(*) n FROM import_created_entities WHERE job_id = ?', [imported.id]), 0)
    const done = await rollBack(projectId, imported, [])
    console.log(`BUG-466 legacy: ${JSON.stringify({ status: done.status, counts: counts(done.p) })}`)
    assert.equal(done.status, 'succeeded', done.error ?? '')
    assert.deepEqual(counts(done.p), [1, 1, 1, 1, 0])
    assert.equal(await exists('milestones', created.milestone[0]!), 0)
  })

  it('N-WI-21 task-02: deletes a created milestone that was closed since, when no run uses it', async () => {
    const projectId = await newProject('closed')
    const closed = await milestone(projectId, 'Closed milestone', '761')
    await ms.closeMilestone({ actorId: SEED_ADMIN_ID, projectId, milestoneId: closed })
    const imported = await importJob(projectId, { milestone: [closed] })
    const done = await rollBack(projectId, imported, [])
    assert.equal(done.status, 'succeeded', done.error ?? '')
    assert.equal(done.p.deletedMilestoneCount, 1)
    assert.equal(await exists('milestones', closed), 0)
  })

  it('deletes the milestone of a pendingCreates note still left when the import job ended (resolved by Testiny id)', async () => {
    const projectId = await newProject('note')
    // A cut slice made Testiny milestone 741 and the job then ended with its note still set; 742 was never made.
    const noted = await milestone(projectId, 'Noted milestone', '741')
    const imported = await importJob(projectId, {}, { progress: { pendingCreates: { kind: 'milestones', externalIds: ['741', '742'] } } })
    const done = await rollBack(projectId, imported, [])
    console.log(`BUG-466 left note: ${JSON.stringify({ status: done.status, counts: counts(done.p) })}`)
    assert.equal(done.status, 'succeeded', done.error ?? '')
    assert.equal(done.p.deletedMilestoneCount, 1)
    assert.equal(await exists('milestones', noted), 0)
  })

  it('a rollback without importJobId (a CSV import, or a job queued before this change) removes nothing more', async () => {
    const projectId = await newProject('csv')
    const untouched = await plan(projectId, 'Not this import', '551')
    const queued = await jobs.enqueueBulkJob({
      projectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_rollback',
      payload: { importId: `csv-${stamp}`, scope: 'cases', createdCaseIds: [], createdFolderIds: [], createdFieldIds: [] },
    })
    jobIds.push(queued.id)
    const done = await drained(queued.id)
    assert.equal(done.status, 'succeeded', done.error ?? '')
    assert.equal(done.p.recycledPlanCount, undefined)
    assert.equal(done.p.keptCreatedCount, undefined)
    const [row] = await rows<{ recycled_at: Date | null }>('SELECT recycled_at FROM test_plans WHERE id = ?', [untouched])
    assert.equal(row!.recycled_at, null)
  })
})
