/**
 * BUG-274 (cloning a very large project loads it all into memory), with WI-116 (task-03): a project of 1,200 cases,
 * with a folder tree, a plan (a static query and plan cases), a run with step snapshots, results, events, a defect
 * link and an assignee, a requirement link, and one run case whose case left the project (BUG-239), is cloned twice:
 * in one transaction (`cloneProject`) and by a `project_clone` job stopped after its first case chunk and then
 * retried. Both copies have the same rows per table, the same refs, nothing pointing at the source, and the job's
 * copy stays `building` (hidden) until its last step. A clone job that fails for good hands its half-built project to
 * a `project_delete` job, which removes it. The source stays editable while its clone runs: a case created after the
 * cases phase and added to a plan and a run is left out of the copy's plan and run, and counted. Jobs are queued with `ready: false`, so a running server's drain never
 * claims them. Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts). Run from
 * packages/db:
 *   node --env-file=../../.env --import tsx --test services/project-clone-job.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const TABLES: Array<[string, string]> = [
  ['folders', 'SELECT COUNT(*) n FROM folders WHERE project_id = ?'],
  ['test_cases', 'SELECT COUNT(*) n FROM test_cases WHERE project_id = ?'],
  ['test_case_steps', 'SELECT COUNT(*) n FROM test_case_steps s JOIN test_cases c ON c.id = s.test_case_id WHERE c.project_id = ?'],
  ['case_versions', 'SELECT COUNT(*) n FROM case_versions v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?'],
  ['case_comments', 'SELECT COUNT(*) n FROM case_comments x JOIN test_cases c ON c.id = x.test_case_id WHERE c.project_id = ?'],
  ['case_requirements', 'SELECT COUNT(*) n FROM case_requirements x JOIN test_cases c ON c.id = x.test_case_id WHERE c.project_id = ?'],
  ['requirements', 'SELECT COUNT(*) n FROM requirements WHERE project_id = ?'],
  ['test_plans', 'SELECT COUNT(*) n FROM test_plans WHERE project_id = ?'],
  ['test_plan_cases', 'SELECT COUNT(*) n FROM test_plan_cases x JOIN test_plans p ON p.id = x.test_plan_id WHERE p.project_id = ?'],
  ['test_runs', 'SELECT COUNT(*) n FROM test_runs WHERE project_id = ?'],
  ['test_run_cases', 'SELECT COUNT(*) n FROM test_run_cases x JOIN test_runs r ON r.id = x.test_run_id WHERE r.project_id = ?'],
  ['run_case_step_snapshots', 'SELECT COUNT(*) n FROM run_case_step_snapshots s JOIN test_run_cases x ON x.id = s.test_run_case_id JOIN test_runs r ON r.id = x.test_run_id WHERE r.project_id = ?'],
  ['run_step_results', 'SELECT COUNT(*) n FROM run_step_results s JOIN test_run_cases x ON x.id = s.test_run_case_id JOIN test_runs r ON r.id = x.test_run_id WHERE r.project_id = ?'],
  ['run_case_events', 'SELECT COUNT(*) n FROM run_case_events s JOIN test_run_cases x ON x.id = s.test_run_case_id JOIN test_runs r ON r.id = x.test_run_id WHERE r.project_id = ?'],
  ['run_defect_links', 'SELECT COUNT(*) n FROM run_defect_links s JOIN test_run_cases x ON x.id = s.test_run_case_id JOIN test_runs r ON r.id = x.test_run_id WHERE r.project_id = ?'],
  ['run_assignees', 'SELECT COUNT(*) n FROM run_assignees s JOIN test_runs r ON r.id = s.test_run_id WHERE r.project_id = ?'],
]

describe('a large project clone as a job (BUG-274)', { skip }, () => {
  let clone: typeof import('./ProjectCloneService')
  let jobs: typeof import('./BulkJobService')
  let createId: () => string
  const stamp = Date.now().toString(36)
  const A = SEED_ADMIN_ID
  let sourceId = ''
  let sourcePlanId = ''
  let sourceRunId = ''
  const lateIds: string[] = []
  let otherId = ''
  let syncId = ''
  let jobCloneId = ''
  let finishedCloneId = ''
  const made: string[] = []
  /** BUG-563's half-built clones, removed in after() if a spec left them. */
  const halfBuilt: string[] = []

  const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
    ((await pool!.query(sql, args)) as unknown as [T[]])[0]
  const n = async (sql: string, args: unknown[]) => Number((await q<{ n: number }>(sql, args))[0]!.n)
  const counts = async (projectId: string) =>
    Object.fromEntries(await Promise.all(TABLES.map(async ([name, sql]) => [name, await n(sql, [projectId])] as const)))
  const jobRow = async (id: string) => {
    const { db } = await import('../src/index')
    const { bulkJobs } = await import('../schema')
    const { eq } = await import('drizzle-orm')
    const [row] = await db.select().from(bulkJobs).where(eq(bulkJobs.id, id)).limit(1)
    return row!
  }
  async function queueClone(slug: string): Promise<string> {
    const job = await jobs.enqueueBulkJob({
      projectId: sourceId,
      actorId: A,
      jobType: 'project_clone',
      ready: false,
      payload: { sourceProjectId: sourceId, slug, name: slug, sourceName: 'Spec clone source' },
    })
    return job.id
  }

  before(async () => {
    clone = await import('./ProjectCloneService')
    jobs = await import('./BulkJobService')
    ;({ createId } = await import('../src/utils/id'))
    const { db } = await import('../src/index')
    const s = await import('../schema')
    const { createProject } = await import('./ProjectService')
    sourceId = (await createProject({ actorId: A, orgId: SEED_ORG_ID, slug: `spec-clsrc-${stamp}`, name: 'Spec clone source' })).id
    otherId = (await createProject({ actorId: A, orgId: SEED_ORG_ID, slug: `spec-clother-${stamp}`, name: 'Spec clone other' })).id
    made.push(sourceId, otherId)
    // A folder tree: two roots, a child each.
    const folderIds = Array.from({ length: 4 }, () => createId())
    await db.insert(s.folders).values([
      { id: folderIds[0]!, projectId: sourceId, name: 'Root A' },
      { id: folderIds[1]!, projectId: sourceId, name: 'Root B' },
      { id: folderIds[2]!, projectId: sourceId, parentId: folderIds[0]!, name: 'Child A' },
      { id: folderIds[3]!, projectId: sourceId, parentId: folderIds[1]!, name: 'Child B' },
    ])
    const cases = Array.from({ length: 1200 }, (_, i) => ({
      id: createId(),
      caseRef: `TC-${i + 1}`,
      projectId: sourceId,
      folderId: folderIds[i % 4]!,
      title: `Clone source case ${i + 1}`,
      createdBy: A,
      position: i + 1,
    }))
    const steps = cases.flatMap((c) => [1, 2].map((position) => ({ id: createId(), testCaseId: c.id, position, action: `Step ${position}`, expectedResult: 'OK' })))
    for (let i = 0; i < cases.length; i += 300) await db.insert(s.testCases).values(cases.slice(i, i + 300))
    for (let i = 0; i < steps.length; i += 300) await db.insert(s.testCaseSteps).values(steps.slice(i, i + 300))
    await db.insert(s.caseVersions).values({ id: createId(), caseId: cases[0]!.id, versionNo: 1, snapshot: {} as never, changes: [] as never, createdBy: A })
    await db.insert(s.caseComments).values({ id: createId(), testCaseId: cases[1]!.id, testCaseStepId: steps[2]!.id, authorId: A, body: 'On step 1' })
    const requirementId = createId()
    await db.insert(s.requirements).values({ id: requirementId, projectId: sourceId, requirementRef: 'REQ-7', title: 'A requirement' })
    await db.insert(s.caseRequirements).values({ id: createId(), testCaseId: cases[5]!.id, requirementId })
    // A plan: a static query over three cases (one of them the last, in the second chunk), and its plan cases.
    const planId = createId()
    sourcePlanId = planId
    const planCaseIds = [cases[0]!.id, cases[600]!.id, cases[1199]!.id]
    await db.insert(s.testPlans).values({
      id: planId,
      projectId: sourceId,
      planRef: 'PLAN-3',
      title: 'Spec plan',
      queryDefinition: [{ id: 'q1', title: 'Static', type: 'static', caseIds: planCaseIds }, { id: 'q2', title: 'Folder', type: 'folder', folderIds: [folderIds[2]!, '__unfiled__'] }],
    })
    await db.insert(s.testPlanCases).values(planCaseIds.map((testCaseId, i) => ({ id: createId(), testPlanId: planId, testCaseId, position: i })))
    // A run of 20 cases with snapshots, a result, events, a defect link and an assignee; plus one run case whose case
    // is another project's (BUG-239: left out and counted).
    const foreignCase = createId()
    await db.insert(s.testCases).values({ id: foreignCase, caseRef: 'TC-1', projectId: otherId, title: 'Moved away', createdBy: A })
    made.push(foreignCase)
    const runId = createId()
    sourceRunId = runId
    await db.insert(s.testRuns).values({ id: runId, projectId: sourceId, runRef: 'RUN-4', title: 'Spec run', testPlanId: planId, createdBy: A })
    await db.insert(s.runAssignees).values({ id: createId(), testRunId: runId, userId: A })
    for (const [i, c] of [...cases.slice(0, 20), { id: foreignCase, caseRef: 'TC-1', title: 'Moved away' }].entries()) {
      const runCaseId = createId()
      await db.insert(s.testRunCases).values({ id: runCaseId, testRunId: runId, testCaseId: c.id, snapshotCaseRef: c.caseRef, snapshotTitle: c.title, snapshotPriority: 'medium', snapshotType: 'functional', status: i === 0 ? 'pass' : 'not_run', ...(i === 0 ? { executedAt: new Date() } : {}) })
      const stepRow = steps.find((st) => st.testCaseId === c.id)
      const snapId = createId()
      await db.insert(s.runCaseStepSnapshots).values({ id: snapId, testRunCaseId: runCaseId, position: 1, action: 'Step 1', originalStepId: stepRow?.id ?? null })
      await db.insert(s.runStepResults).values({ id: createId(), testRunCaseId: runCaseId, stepSnapshotId: snapId, status: i === 0 ? 'pass' : 'not_run' })
      await db.insert(s.runCaseEvents).values({ id: createId(), testRunCaseId: runCaseId, event: 'created', at: new Date() })
      if (i === 0) await db.insert(s.runDefectLinks).values({ id: createId(), testRunCaseId: runCaseId, defectRef: 'DEF-1' } as never)
    }
    await pool!.query(
      "INSERT INTO ref_counters (project_id, entity_type, next_value) VALUES (?, 'case', 1201) ON DUPLICATE KEY UPDATE next_value = 1201",
      [sourceId],
    )
  })

  after(async () => {
    const { db } = await import('../src/index')
    const s = await import('../schema')
    const { inArray } = await import('drizzle-orm')
    const { clearProjectContentData } = await import('../src/seed/clear')
    const ids = [sourceId, otherId, syncId, jobCloneId, finishedCloneId, ...halfBuilt].filter(Boolean)
    for (const id of ids) {
      await pool!.query('DELETE FROM bulk_jobs WHERE project_id = ?', [id])
      await clearProjectContentData(db as never, [id]).catch(() => {})
      await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [id])
      await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [id])
      await pool!.query('DELETE FROM custom_field_project_assignments WHERE project_id = ?', [id])
      await pool!.query('DELETE FROM ref_counters WHERE project_id = ?', [id])
    }
    if (ids.length) await db.delete(s.projects).where(inArray(s.projects.id, ids)).catch(() => {})
    await pool?.end()
  })

  it('the job stops after its first chunk with its copy hidden, and a retry finishes the same copy as the sync clone', async () => {
    syncId = (await clone.cloneProject({ actorId: A, sourceProjectId: sourceId, slug: `spec-clsync-${stamp}`, name: 'Sync copy' })).id
    const jobId = await queueClone(`spec-cljob-${stamp}`)
    let chunks = 0
    const firstRow = await jobRow(jobId)
    await assert.rejects(
      () =>
        clone.runProjectCloneJob(firstRow, async () => {}, {
          afterChunk: () => {
            chunks += 1
            if (chunks === 1) throw new Error('forced stop after the first case chunk')
          },
        }),
      /forced stop/,
    )
    const stopped = await jobRow(jobId)
    jobCloneId = stopped.resultEntityId!
    assert.ok(jobCloneId)
    const [state] = await q<{ status: string }>('SELECT status FROM projects WHERE id = ?', [jobCloneId])
    assert.equal(state!.status, 'building')
    assert.equal(await n('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [jobCloneId]), 1000)
    assert.deepEqual((stopped.progressPayload as { cursor?: { phase: string } }).cursor?.phase, 'cases')
    // Hidden: no access, no list.
    const access = await import('../src/rbac/accessible-projects')
    assert.ok(!(await access.listAccessibleProjectIds(A)).includes(jobCloneId))

    const done = await clone.runProjectCloneJob(await jobRow(jobId), async () => {})
    assert.equal(done.resultEntityId, jobCloneId)
    const [after] = await q<{ status: string }>('SELECT status FROM projects WHERE id = ?', [jobCloneId])
    assert.equal(after!.status, 'active')

    const source = await counts(sourceId)
    const sync = await counts(syncId)
    const job = await counts(jobCloneId)
    assert.deepEqual(job, sync)
    // The source minus BUG-239's one run case (with its snapshot, result and event).
    assert.equal(job.test_run_cases, source.test_run_cases - 1)
    assert.equal(job.test_cases, 1200)
    assert.equal(job.test_case_steps, 2400)

    const refs = async (id: string) => (await q<{ r: string }>('SELECT case_ref r FROM test_cases WHERE project_id = ? ORDER BY case_ref', [id])).map((x) => x.r)
    assert.deepEqual(await refs(jobCloneId), await refs(syncId))
    // Nothing points back at the source.
    for (const id of [syncId, jobCloneId]) {
      assert.equal(await n('SELECT COUNT(*) n FROM test_run_cases x JOIN test_runs r ON r.id = x.test_run_id JOIN test_cases c ON c.id = x.test_case_id WHERE r.project_id = ? AND c.project_id <> ?', [id, id]), 0)
      assert.equal(await n('SELECT COUNT(*) n FROM test_plan_cases x JOIN test_plans p ON p.id = x.test_plan_id JOIN test_cases c ON c.id = x.test_case_id WHERE p.project_id = ? AND c.project_id <> ?', [id, id]), 0)
      assert.equal(await n('SELECT COUNT(*) n FROM run_case_step_snapshots s JOIN test_run_cases x ON x.id = s.test_run_case_id JOIN test_runs r ON r.id = x.test_run_id LEFT JOIN test_case_steps st ON st.id = s.original_step_id LEFT JOIN test_cases c ON c.id = st.test_case_id WHERE r.project_id = ? AND (s.original_step_id IS NULL OR c.project_id <> ?)', [id, id]), 0)
      assert.equal(await n('SELECT COUNT(*) n FROM folders f JOIN folders p ON p.id = f.parent_id WHERE f.project_id = ? AND p.project_id <> ?', [id, id]), 0)
      assert.equal(await n('SELECT COUNT(*) n FROM case_comments x JOIN test_cases c ON c.id = x.test_case_id JOIN test_case_steps st ON st.id = x.test_case_step_id WHERE c.project_id = ? AND st.test_case_id <> c.id', [id]), 0)
      // The static query names the copy's cases, by ref the same three.
      const [plan] = await q<{ qd: string | Array<{ caseIds?: string[]; folderIds?: string[] }> }>('SELECT query_definition qd FROM test_plans WHERE project_id = ?', [id])
      const qd = typeof plan!.qd === 'string' ? JSON.parse(plan!.qd) : plan!.qd
      const staticIds: string[] = qd[0].caseIds
      assert.equal(staticIds.length, 3)
      const named = await q<{ r: string }>('SELECT case_ref r FROM test_cases WHERE project_id = ? AND id IN (?) ORDER BY id', [id, staticIds])
      assert.deepEqual(named.map((x) => x.r).sort(), ['TC-1', 'TC-1200', 'TC-601'])
      assert.equal(await n('SELECT COUNT(*) n FROM folders WHERE project_id = ? AND id = ?', [id, qd[1].folderIds[0]]), 1)
      // Refs continue after the copy's highest; one project.cloned row with BUG-239's count.
      const [counter] = await q<{ v: number }>("SELECT next_value v FROM ref_counters WHERE project_id = ? AND entity_type = 'case'", [id])
      assert.equal(Number(counter!.v), 1201)
      const audit = await q<{ nv: string | { skipped: { runCases: number } } }>("SELECT new_value nv FROM audit_log WHERE project_id = ? AND action = 'project.cloned'", [id])
      assert.equal(audit.length, 1)
      const nv = typeof audit[0]!.nv === 'string' ? JSON.parse(audit[0]!.nv) : audit[0]!.nv
      assert.equal(nv.skipped.runCases, 1)
      assert.equal(await n('SELECT COUNT(*) n FROM test_cases WHERE project_id = ? AND last_result = ?', [id, 'pass']), 1)
    }
    // A second run after it finished changes nothing.
    await clone.runProjectCloneJob(await jobRow(jobId), async () => {})
    assert.equal(await n("SELECT COUNT(*) n FROM audit_log WHERE project_id = ? AND action = 'project.cloned'", [jobCloneId]), 1)
  })

  it('cloneProjectOrQueue queues a job for 1,000 cases or more and refuses a taken key', async () => {
    const queued = await clone.cloneProjectOrQueue({ actorId: A, sourceProjectId: sourceId, slug: `spec-clq-${stamp}` })
    assert.equal(queued.kind, 'queued')
    if (queued.kind === 'queued') {
      assert.equal(queued.caseCount, 1200)
      // Hold it back from any drain, then remove it.
      await pool!.query("UPDATE bulk_jobs SET ready = 0 WHERE id = ? AND status = 'queued'", [queued.jobId])
      // The reserved key is refused while the job is queued.
      await assert.rejects(
        () => clone.cloneProjectOrQueue({ actorId: A, sourceProjectId: sourceId, slug: `spec-clq-${stamp}` }),
        (err: unknown) => (err as { code?: string }).code === 'DUPLICATE_SLUG',
      )
      await pool!.query('DELETE FROM bulk_jobs WHERE id = ?', [queued.jobId])
    }
    await assert.rejects(
      () => clone.cloneProjectOrQueue({ actorId: A, sourceProjectId: sourceId, slug: `spec-clsync-${stamp}` }),
      (err: unknown) => (err as { code?: string }).code === 'DUPLICATE_SLUG',
    )
  })

  it('a clone job that fails for good hands its half-built project to a project_delete job, which removes it', async () => {
    const jobId = await queueClone(`spec-clfail-${stamp}`)
    const failRow = await jobRow(jobId)
    await assert.rejects(
      () => clone.runProjectCloneJob(failRow, async () => {}, { afterChunk: () => { throw new Error('stop') } }),
      /stop/,
    )
    const half = (await jobRow(jobId)).resultEntityId!
    await pool!.query("UPDATE bulk_jobs SET status = 'failed', finished_at = NOW() WHERE id = ?", [jobId])
    await clone.failProjectClonesOf([jobId])
    const [state] = await q<{ status: string }>('SELECT status FROM projects WHERE id = ?', [half])
    assert.equal(state!.status, 'deleting')
    const message = (await jobRow(jobId)).progressPayload as { message?: string }
    assert.equal(message.message, 'Clone failed; the partial copy is being removed.')
    const [del] = await q<{ id: string }>("SELECT id FROM bulk_jobs WHERE project_id = ? AND job_type = 'project_delete'", [half])
    assert.ok(del)
    const { runProjectDeleteJob } = await import('./ProjectDeleteService')
    for (let i = 0; i < 50; i++) {
      const row = await jobRow(del!.id).catch(() => null)
      if (!row) break
      const out = await runProjectDeleteJob(row, { at: Date.now() })
      if (!('continueLater' in out)) break
    }
    assert.equal(await n('SELECT COUNT(*) n FROM projects WHERE id = ?', [half]), 0)
    assert.equal(await n('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [half]), 0)
    assert.equal(await n("SELECT COUNT(*) n FROM notifications WHERE bulk_job_id = ? AND type = 'job_succeeded'", [del!.id]), 1)
    // The clone job (on the source) outlives its half-built project.
    assert.equal(await n('SELECT COUNT(*) n FROM bulk_jobs WHERE id = ?', [jobId]), 1)
  })

  /** BUG-563: a clone that fails for good while building, handed to its `project_delete` job (queued, not run). */
  async function failedCloneHandedToDelete(tag: string): Promise<{ jobId: string; half: string; deleteId: string }> {
    const jobId = await queueClone(`spec-${tag}-${stamp}`)
    await assert.rejects(
      async () => clone.runProjectCloneJob(await jobRow(jobId), async () => {}, { afterChunk: () => { throw new Error('stop') } }),
      /stop/,
    )
    const half = (await jobRow(jobId)).resultEntityId!
    halfBuilt.push(half)
    await pool!.query("UPDATE bulk_jobs SET status = 'failed', finished_at = NOW() WHERE id = ?", [jobId])
    await clone.failProjectClonesOf([jobId])
    const [del] = await q<{ id: string; c: string | null }>(
      "SELECT id, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.cloneJobId')) c FROM bulk_jobs WHERE project_id = ? AND job_type = 'project_delete'",
      [half],
    )
    assert.ok(del)
    assert.equal(del!.c, jobId, "the removal's payload names the clone job")
    // Never claimed by another drain while the spec holds it.
    await pool!.query('UPDATE bulk_jobs SET ready = 0 WHERE id = ?', [del!.id])
    return { jobId, half, deleteId: del!.id }
  }

  async function assertHiddenBuilding(half: string, cloneJobId: string, recovered: boolean) {
    const [state] = await q<{ status: string }>('SELECT status FROM projects WHERE id = ?', [half])
    assert.equal(state!.status, 'building', 'back to building, never archived')
    const access = await import('../src/rbac/accessible-projects')
    const [orgAdmin] = await q<{ id: string }>(
      `SELECT u.id FROM users u JOIN role_definitions r ON r.id = u.role_definition_id
        WHERE u.org_id = ? AND r.name = 'Administrator' AND u.is_active = 1 LIMIT 1`,
      [SEED_ORG_ID],
    )
    for (const userId of [A, ...(orgAdmin ? [orgAdmin.id] : [])]) {
      assert.ok(!(await access.listAccessibleProjectIds(userId)).includes(half), `hidden from ${userId}`)
    }
    const audit = await q<{ md: string | Record<string, unknown> }>(
      "SELECT metadata md FROM audit_log WHERE entity_type = 'project' AND entity_id = ? AND action = 'project.delete_failed' ORDER BY created_at DESC, id DESC",
      [half],
    )
    assert.equal(audit.length, 1)
    const md = typeof audit[0]!.md === 'string' ? JSON.parse(audit[0]!.md) : audit[0]!.md
    assert.equal(md.reason, 'clone_failed')
    assert.equal(md.cloneJobId, cloneJobId)
    assert.equal(Boolean(md.recovered), recovered)
  }

  it('BUG-563: a failed clone whose removal fails for good goes back to building, hidden; a drain a day later removes it', async () => {
    const { jobId, half, deleteId } = await failedCloneHandedToDelete('clrmfail')
    const deletes = await import('./ProjectDeleteService')
    await pool!.query("UPDATE bulk_jobs SET status = 'failed', finished_at = NOW(), last_error = 'forced refusal (test)' WHERE id = ?", [deleteId])
    await deletes.restoreArchivedAfterFailedDeleteOf([deleteId])
    await assertHiddenBuilding(half, jobId, false)

    // An hour after the failure: nothing is queued.
    await pool!.query('UPDATE bulk_jobs SET finished_at = NOW() - INTERVAL 1 HOUR WHERE id = ?', [deleteId])
    assert.equal(await clone.retryFailedCloneRemovals(), 0)
    assert.equal(await n("SELECT COUNT(*) n FROM bulk_jobs WHERE project_id = ? AND job_type = 'project_delete'", [half]), 1)

    // 25 hours after: one drain queues the removal again with the same cloneJobId, and the drains remove the project.
    await pool!.query('UPDATE bulk_jobs SET finished_at = NOW() - INTERVAL 25 HOUR WHERE id = ?', [deleteId])
    await jobs.drainBulkJobs({ limit: 20 })
    const started = await q<{ md: string | Record<string, unknown> }>(
      "SELECT metadata md FROM audit_log WHERE entity_type = 'project' AND entity_id = ? AND action = 'project.delete_started' ORDER BY created_at, id",
      [half],
    )
    assert.equal(started.length, 2, 'a second removal was queued')
    const md = typeof started[1]!.md === 'string' ? JSON.parse(started[1]!.md) : started[1]!.md
    assert.deepEqual({ reason: md.reason, cloneJobId: md.cloneJobId }, { reason: 'clone_failed', cloneJobId: jobId })
    for (let i = 0; i < 50 && (await n('SELECT COUNT(*) n FROM projects WHERE id = ?', [half])) > 0; i++) {
      const [retry] = await q<{ status: string; c: string | null }>(
        "SELECT status, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.cloneJobId')) c FROM bulk_jobs WHERE project_id = ? AND job_type = 'project_delete' AND id <> ?",
        [half, deleteId],
      )
      if (i === 0 && retry) assert.equal(retry.c, jobId, "the retry's payload names the clone job")
      await jobs.drainBulkJobs({ limit: 20 })
    }
    assert.equal(await n('SELECT COUNT(*) n FROM projects WHERE id = ?', [half]), 0, 'the retried removal removed it')
    assert.equal(await n('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [half]), 0)
  })

  it('BUG-563: a clone removal found stuck in deleting goes back to building (BUG-319 recovery)', async () => {
    const { jobId, half, deleteId } = await failedCloneHandedToDelete('clstuck')
    // A stop between failing its job and restoring it: deleting, with no live delete job.
    await pool!.query("UPDATE bulk_jobs SET status = 'failed', finished_at = NOW(), last_error = 'stopped (test)' WHERE id = ?", [deleteId])
    const deletes = await import('./ProjectDeleteService')
    assert.ok((await deletes.recoverStuckProjectDeletes()) >= 1)
    await assertHiddenBuilding(half, jobId, true)
  })

  it("BUG-563: the retry's query reads indexes, never a scan of projects or bulk_jobs", async () => {
    const { db } = await import('../src/index')
    const { sql } = await import('drizzle-orm')
    const result = await db.execute(sql`EXPLAIN ${clone.failedCloneRemovalsQuery()}`)
    const plan = ((Array.isArray(result) ? result[0] : result) as unknown as Array<Record<string, unknown>>).map((row) => ({
      table: row.table,
      type: row.type,
      key: row.key,
      rows: row.rows,
      Extra: row.Extra,
    }))
    console.log(`BUG-563 EXPLAIN: ${JSON.stringify(plan)}`)
    for (const row of plan) assert.notEqual(row.type, 'ALL', `${row.table} is scanned`)
  })

  it('BUG-546: a clone job that fails for good after its project went active counts as succeeded, with a success notice', async () => {
    const jobId = await queueClone(`spec-clfinished-${stamp}`)
    // Run it to the end, as the drain would (a slice may hand back with continueLater).
    for (let i = 0; i < 20; i++) {
      const out = await clone.runProjectCloneJob(await jobRow(jobId), async () => {})
      finishedCloneId = out.resultEntityId ?? finishedCloneId
      if (!out.continueLater) break
    }
    assert.ok(finishedCloneId)
    const [built] = await q<{ status: string }>('SELECT status FROM projects WHERE id = ?', [finishedCloneId])
    assert.equal(built!.status, 'active')
    // The crash before the success write: still running, out of attempts, its lease long gone. The lease sweep fails it.
    await pool!.query(
      "UPDATE bulk_jobs SET status = 'running', attempts = 3, locked_by = 'dead-worker', locked_at = NOW() - INTERVAL 11 MINUTE, started_at = NOW() WHERE id = ?",
      [jobId],
    )
    await jobs.drainBulkJobs({ limit: 20 })
    const row = await jobRow(jobId)
    assert.equal(row.status, 'succeeded')
    assert.equal(row.lastError, null)
    assert.equal(row.resultEntityId, finishedCloneId)
    const progress = row.progressPayload as { phase?: string; message?: string }
    assert.equal(progress.phase, 'done')
    assert.equal(progress.message, `Cloned Spec clone source as spec-clfinished-${stamp}`)
    const [after] = await q<{ status: string }>('SELECT status FROM projects WHERE id = ?', [finishedCloneId])
    assert.equal(after!.status, 'active')
    assert.equal(await n("SELECT COUNT(*) n FROM bulk_jobs WHERE project_id = ? AND job_type = 'project_delete'", [finishedCloneId]), 0, 'no removal queued')
    const [notice] = await q<{ type: string }>('SELECT type FROM notifications WHERE user_id = ? AND bulk_job_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', [A, jobId])
    assert.equal(notice?.type, 'job_succeeded')
  })

  it('a case created in the source after the cases phase is left out of the copy\'s plan and run, and counted', async () => {
    const { db } = await import('../src/index')
    const s = await import('../schema')
    const jobId = await queueClone(`spec-cllate-${stamp}`)
    let casesChunks = 0
    const done = await clone.runProjectCloneJob(await jobRow(jobId), async () => {}, {
      afterChunk: async (cursor) => {
        if (cursor.phase !== 'cases' || ++casesChunks !== 2) return
        // The cases phase has just finished: a person adds a case to the source, its plan and its run.
        const caseId = createId()
        lateIds.push(caseId)
        await db.insert(s.testCases).values({ id: caseId, caseRef: 'TC-1201', projectId: sourceId, title: 'Added mid-clone', createdBy: A })
        await db.insert(s.testPlanCases).values({ id: createId(), testPlanId: sourcePlanId, testCaseId: caseId, position: 99 })
        const runCaseId = createId()
        await db.insert(s.testRunCases).values({ id: runCaseId, testRunId: sourceRunId, testCaseId: caseId, snapshotCaseRef: 'TC-1201', snapshotTitle: 'Added mid-clone', snapshotPriority: 'medium', snapshotType: 'functional' })
        const snapId = createId()
        await db.insert(s.runCaseStepSnapshots).values({ id: snapId, testRunCaseId: runCaseId, position: 1, action: 'Step 1' })
        await db.insert(s.runStepResults).values({ id: createId(), testRunCaseId: runCaseId, stepSnapshotId: snapId, status: 'not_run' })
        await db.insert(s.runCaseEvents).values({ id: createId(), testRunCaseId: runCaseId, event: 'created', at: new Date() })
      },
    })
    assert.equal(casesChunks, 2)
    const copyId = done.resultEntityId!
    try {
      assert.equal(await n('SELECT COUNT(*) n FROM projects WHERE id = ? AND status = ?', [copyId, 'active']), 1)
      assert.equal(await n('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [copyId]), 1200)
      const copy = await counts(copyId)
      const sync = await counts(syncId)
      // The same as the sync copy made before the case existed: the late case's plan case, run case and its children are not in it.
      assert.deepEqual(copy, sync)
      const [audit] = await q<{ nv: string | { skipped: { runCases: number; planCases: number } } }>(
        "SELECT new_value nv FROM audit_log WHERE project_id = ? AND action = 'project.cloned'",
        [copyId],
      )
      const nv = typeof audit!.nv === 'string' ? JSON.parse(audit!.nv) : audit!.nv
      assert.deepEqual({ runCases: nv.skipped.runCases, planCases: nv.skipped.planCases }, { runCases: 2, planCases: 1 })
    } finally {
      const { clearProjectContentData } = await import('../src/seed/clear')
      await clearProjectContentData(db as never, [copyId]).catch(() => {})
      for (const table of ['audit_log', 'project_roles', 'custom_field_project_assignments', 'ref_counters', 'bulk_jobs']) {
        await pool!.query(`DELETE FROM ${table} WHERE project_id = ?`, [copyId])
      }
      await pool!.query('DELETE FROM projects WHERE id = ?', [copyId])
    }
  })
})
