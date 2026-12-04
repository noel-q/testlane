/**
 * G7 (purge redesign), BUG-163 (purged cases and runs reappear in Archive): a Super Admin
 * purge with ALLOW_TRUE_PURGE deletes a case or run for real, with its results and
 * attachment files; refuses a case with results or in a Closed or Archived run; deletes a
 * plan with its report share; deletes a folder's recycled rows and re-parents a live child.
 * With the flag off, a case and a run purge as before (archived, `recycled_at` NULL). Restore
 * is never refused for age. Writes data and objects, so it runs only on a disposable
 * database (src/testing/disposable-db.ts) with S3 configured (the lane's own bucket).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/purge-final.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { isS3Configured } from '../src/storage/s3-config'
import { createId } from '../src/utils/id'

const skipDb = skipUnlessDisposable()
const skip = skipDb || (isS3Configured() ? false : 'S3 is not configured')
const pool: mysql.Pool | undefined = skipDb ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

async function count(sql: string, params: unknown[]): Promise<number> {
  const [[row]] = (await pool!.query(sql, params)) as unknown as [Array<{ n: number }>]
  return Number(row!.n)
}

async function one<T>(sql: string, params: unknown[]): Promise<T> {
  const [[row]] = (await pool!.query(sql, params)) as unknown as [T[]]
  return row!
}

describe('true purge (G7)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let runs: typeof import('./TestRunService')
  let plans: typeof import('./TestPlanService')
  let s3: typeof import('../src/storage/s3-client')
  const stamp = Date.now().toString(36)
  const actorId = SEED_ADMIN_ID
  let projectId = ''
  let seq = 0
  const savedFlag = process.env.ALLOW_TRUE_PURGE

  before(async () => {
    cases = await import('./TestCaseService')
    runs = await import('./TestRunService')
    plans = await import('./TestPlanService')
    s3 = await import('../src/storage/s3-client')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-purge-${stamp}`
    projectId = (await createProject({ actorId, orgId: SEED_ORG_ID, slug, name: slug })).id
  })

  beforeEach(() => {
    process.env.ALLOW_TRUE_PURGE = 'true'
  })

  after(() => {
    if (savedFlag === undefined) delete process.env.ALLOW_TRUE_PURGE
    else process.env.ALLOW_TRUE_PURGE = savedFlag
  })

  async function newCase(title = `Case ${++seq}`): Promise<{ id: string; caseRef: string }> {
    const c = await cases.createCase({
      actorId,
      projectId,
      title,
      steps: [{ action: `Do ${title}`, expectedResult: 'Done' }],
    })
    return { id: c.id, caseRef: c.caseRef }
  }

  async function attach(entityType: 'test_case' | 'test_run_case' | 'run_step_result', entityId: string): Promise<string> {
    const { createAttachment } = await import('./AttachmentService')
    const a = await createAttachment({
      actorId,
      projectId,
      entityType,
      entityId,
      filename: 'spec.txt',
      contentType: 'text/plain',
      contentBase64: Buffer.from(`spec ${entityType} ${entityId}`).toString('base64'),
    })
    return (await one<{ s3_key: string }>('SELECT s3_key FROM attachments_metadata WHERE id = ?', [a.id])).s3_key
  }

  /** An execution comment's attachment row and object (no upload route takes that owner yet). */
  async function attachToComment(commentId: string): Promise<string> {
    const key = `spec/${projectId}/comment-${commentId}.txt`
    await s3.putObject(key, new TextEncoder().encode('comment'), 'text/plain')
    await pool!.query(
      `INSERT INTO attachments_metadata (id, org_id, project_id, entity_type, entity_id, filename, content_type, size_bytes, s3_bucket, s3_key, uploaded_by)
       VALUES (?, ?, ?, 'run_execution_comment', ?, 'c.txt', 'text/plain', 7, ?, ?, ?)`,
      [createId(), SEED_ORG_ID, projectId, commentId, process.env.S3_ATTACHMENTS_BUCKET, key, actorId],
    )
    return key
  }

  async function objectExists(key: string): Promise<boolean> {
    try {
      await s3.headObject(key)
      return true
    } catch {
      return false
    }
  }

  async function runCaseIds(runId: string): Promise<string[]> {
    const [rows] = (await pool!.query('SELECT id FROM test_run_cases WHERE test_run_id = ? ORDER BY id', [runId])) as unknown as [
      Array<{ id: string }>,
    ]
    return rows.map((r) => r.id)
  }

  async function auditCount(entityId: string, action: string): Promise<number> {
    return count('SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = ?', [entityId, action])
  }

  it('a case never in a run goes with its steps, versions, comments, attachments and objects', async () => {
    const c = await newCase()
    await cases.updateCase({ actorId, projectId, caseId: c.id, patch: { title: `${c.caseRef} renamed` } })
    await cases.addCaseComment({ actorId, projectId, caseId: c.id, body: 'A comment' })
    const keys = [await attach('test_case', c.id), await attach('test_case', c.id)]
    assert.equal(await count('SELECT COUNT(*) AS n FROM case_versions WHERE case_id = ?', [c.id]) > 0, true)
    for (const key of keys) assert.equal(await objectExists(key), true)
    await cases.recycleCase({ actorId, projectId, caseId: c.id })

    const result = await cases.purgeCaseNow(actorId, projectId, c.id)
    assert.deepEqual(result, { entityType: 'test_case', purgedCount: 1, deleted: true })
    for (const [table, column] of [
      ['test_case_steps', 'test_case_id'],
      ['case_versions', 'case_id'],
      ['case_comments', 'test_case_id'],
    ] as const) {
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, [c.id]), 0, table)
    }
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_cases WHERE id = ?', [c.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM attachments_metadata WHERE entity_id = ?', [c.id]), 0)
    for (const key of keys) assert.equal(await objectExists(key), false)
    assert.equal(await auditCount(c.id, 'case.purged'), 1)
  })

  it('a case untested in an Active run and a plan leaves both; the run keeps its other case', async () => {
    const target = await newCase()
    const other = await newCase()
    const plan = await plans.createPlan({ actorId, projectId, title: `Plan ${stamp}`, caseIds: [target.id, other.id] })
    const run = await runs.createRun({ projectId, createdBy: actorId, name: 'Active run', caseIds: [target.id, other.id] })
    await cases.recycleCase({ actorId, projectId, caseId: target.id })

    await cases.purgeCaseNow(actorId, projectId, target.id)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_case_id = ?', [target.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_plan_cases WHERE test_case_id = ?', [target.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id = ?', [run.id]), 1)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_plan_cases WHERE test_plan_id = ?', [plan.id]), 1)
    const audit = await one<{ metadata: { removedFromRunIds: string[]; removedFromPlanIds: string[] } }>(
      "SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'case.purged'",
      [target.id],
    )
    assert.deepEqual(audit.metadata.removedFromRunIds, [run.id])
    assert.deepEqual(audit.metadata.removedFromPlanIds, [plan.id])
  })

  it('a case untested in a Closed run is refused with CASE_IN_CLOSED_RUN naming the run', async () => {
    const c = await newCase()
    const run = await runs.createRun({ projectId, createdBy: actorId, name: 'Closed run', caseIds: [c.id] })
    await runs.updateRun({ actorId, projectId, runId: run.id, status: 'sealed' })
    await cases.recycleCase({ actorId, projectId, caseId: c.id })
    const { runRef } = await one<{ runRef: string }>('SELECT run_ref AS runRef FROM test_runs WHERE id = ?', [run.id])

    await assert.rejects(cases.purgeCaseNow(actorId, projectId, c.id), (err: Error & { code?: string }) => {
      assert.equal(err.code, 'CASE_IN_CLOSED_RUN')
      assert.match(err.message, new RegExp(runRef))
      return true
    })
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_cases WHERE id = ? AND recycled_at IS NOT NULL', [c.id]), 1)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_case_id = ?', [c.id]), 1)
  })

  it("a case moved in with a Passed result in another project's Active run is refused, and nothing is deleted", async () => {
    const { createProject } = await import('./ProjectService')
    const { updateCaseResult } = await import('./ExecutionService')
    const otherSlug = `spec-purge-src-${stamp}`
    const other = (await createProject({ actorId, orgId: SEED_ORG_ID, slug: otherSlug, name: otherSlug })).id
    const moved = await cases.createCase({ actorId, projectId: other, title: 'Moved with a result', steps: [{ action: 'Do', expectedResult: 'Done' }] })
    const run = await runs.createRun({ projectId: other, createdBy: actorId, name: 'Source project run', caseIds: [moved.id] })
    const [rc] = await runCaseIds(run.id)
    await updateCaseResult({ projectId: other, testRunId: run.id, testRunCaseId: rc!, actorId, status: 'pass' })
    await cases.moveCaseToProject({ actorId, sourceProjectId: other, targetProjectId: projectId, caseId: moved.id })
    // The move keeps its membership in the source project's run; recycle in this project only checks this project's runs.
    await cases.recycleCase({ actorId, projectId, caseId: moved.id })
    const { runRef } = await one<{ runRef: string }>('SELECT run_ref AS runRef FROM test_runs WHERE id = ?', [run.id])

    await assert.rejects(cases.purgeCaseNow(actorId, projectId, moved.id), (err: Error & { code?: string }) => {
      assert.equal(err.code, 'CASE_HAS_RESULTS')
      assert.match(err.message, new RegExp(runRef))
      return true
    })
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_cases WHERE id = ? AND recycled_at IS NOT NULL', [moved.id]), 1)
    assert.equal(await count("SELECT COUNT(*) AS n FROM test_run_cases WHERE id = ? AND status = 'pass'", [rc]), 1)
    assert.equal(await auditCount(moved.id, 'case.purged'), 0)
  })

  it('a case with a Passed result is refused with CASE_HAS_RESULTS naming the run', async () => {
    const c = await newCase()
    const run = await runs.createRun({ projectId, createdBy: actorId, name: 'Result run', caseIds: [c.id] })
    await cases.recycleCase({ actorId, projectId, caseId: c.id })
    // Recorded after Delete (a recycled case can't have results when it is deleted).
    await pool!.query("UPDATE test_run_cases SET status = 'pass', executed_at = NOW() WHERE test_run_id = ?", [run.id])
    const { runRef } = await one<{ runRef: string }>('SELECT run_ref AS runRef FROM test_runs WHERE id = ?', [run.id])

    await assert.rejects(cases.purgeCaseNow(actorId, projectId, c.id), (err: Error & { code?: string }) => {
      assert.equal(err.code, 'CASE_HAS_RESULTS')
      assert.match(err.message, new RegExp(runRef))
      return true
    })
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_cases WHERE id = ?', [c.id]), 1)
  })

  it('a run goes with its results, comments, assignees, attachments, objects and report share', async () => {
    const { updateCaseResult } = await import('./ExecutionService')
    const { addRunCaseComment } = await import('./RunCommentService')
    const { createReportShare } = await import('./ReportShareService')
    const onlyHere = await newCase()
    const second = await newCase()
    const run = await runs.createRun({
      projectId,
      createdBy: actorId,
      name: 'Run to purge',
      caseIds: [onlyHere.id, second.id],
      assigneeIds: [actorId],
    })
    const runCaseOf = async (caseId: string) =>
      (await one<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ? AND test_case_id = ?', [run.id, caseId])).id
    const rc1 = await runCaseOf(onlyHere.id)
    const rc2 = await runCaseOf(second.id)
    await updateCaseResult({ projectId, testRunId: run.id, testRunCaseId: rc1!, actorId, status: 'pass' })
    await updateCaseResult({ projectId, testRunId: run.id, testRunCaseId: rc2!, actorId, status: 'fail', comment: 'broken' })
    const comment = await addRunCaseComment({ projectId, testRunId: run.id, testRunCaseId: rc2!, actorId, content: 'A comment' })
    const snap = await one<{ id: string }>('SELECT id FROM run_case_step_snapshots WHERE test_run_case_id = ? LIMIT 1', [rc1])
    const keys = [await attach('run_step_result', snap.id), await attach('test_run_case', rc2!), await attachToComment(comment.id)]
    const child = await runs.createRun({ projectId, createdBy: actorId, name: 'Re-run', caseIds: [second.id], parentRunId: run.id })
    await createReportShare({ actorId, projectId, title: 'Run share', scopeType: 'run', scopeId: run.id, rangeRuns: 6, compare: false })
    await pool!.query(
      "INSERT IGNORE INTO recent_views (id, user_id, entity_type, entity_id, project_id, display_title) VALUES (?, ?, 'test_run', ?, ?, 'Run')",
      [createId(), actorId, run.id, projectId],
    )
    assert.equal((await one<{ r: string }>('SELECT last_result AS r FROM test_cases WHERE id = ?', [onlyHere.id])).r, 'pass')
    await runs.recycleRun({ actorId, projectId, runId: run.id })

    const result = await runs.purgeRunNow(actorId, projectId, run.id)
    assert.deepEqual(result, { entityType: 'test_run', purgedCount: 1, deleted: true })
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_runs WHERE id = ?', [run.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id = ?', [run.id]), 0)
    for (const table of ['run_step_results', 'run_case_events', 'run_execution_comments', 'run_case_step_snapshots']) {
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE test_run_case_id IN (?, ?)`, [rc1, rc2]), 0, table)
    }
    assert.equal(await count('SELECT COUNT(*) AS n FROM run_assignees WHERE test_run_id = ?', [run.id]), 0)
    assert.equal(
      await count('SELECT COUNT(*) AS n FROM attachments_metadata WHERE entity_id IN (?, ?, ?)', [snap.id, rc2, comment.id]),
      0,
    )
    for (const key of keys) assert.equal(await objectExists(key), false)
    assert.equal(await count("SELECT COUNT(*) AS n FROM report_shares WHERE scope_type = 'run' AND scope_id = ?", [run.id]), 0)
    assert.equal(await count("SELECT COUNT(*) AS n FROM recent_views WHERE entity_type = 'test_run' AND entity_id = ?", [run.id]), 0)
    assert.equal((await one<{ p: string | null }>('SELECT parent_run_id AS p FROM test_runs WHERE id = ?', [child.id])).p, null)
    assert.equal((await one<{ r: string }>('SELECT last_result AS r FROM test_cases WHERE id = ?', [onlyHere.id])).r, 'not_run')
    assert.equal(await auditCount(run.id, 'run.purged'), 1)
  })

  it('a run its create job is still building answers RUN_BUILDING', async () => {
    const run = await runs.createRun({ projectId, createdBy: actorId, name: 'Building', caseIds: [(await newCase()).id] })
    await pool!.query('UPDATE test_runs SET status = ?, recycled_at = NOW() WHERE id = ?', ['archived', run.id])
    const jobId = createId()
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, status, payload, result_entity_id)
       VALUES (?, ?, ?, 'run_create', 'running', JSON_OBJECT(), ?)`,
      [jobId, projectId, actorId, run.id],
    )
    try {
      await assert.rejects(runs.purgeRunNow(actorId, projectId, run.id), { code: 'RUN_BUILDING' })
      assert.equal(await count('SELECT COUNT(*) AS n FROM test_runs WHERE id = ?', [run.id]), 1)
    } finally {
      await pool!.query('DELETE FROM bulk_jobs WHERE id = ?', [jobId])
    }
  })

  it('a plan goes with its report share and recent views; its run keeps working with no plan', async () => {
    const { createReportShare } = await import('./ReportShareService')
    const c = await newCase()
    const plan = await plans.createPlan({ actorId, projectId, title: 'Plan to purge', caseIds: [c.id] })
    const run = await runs.createRun({ projectId, testPlanId: plan.id, createdBy: actorId, name: 'From plan' })
    await createReportShare({ actorId, projectId, title: 'Plan share', scopeType: 'plan', scopeId: plan.id, rangeRuns: 6, compare: false })
    await pool!.query(
      "INSERT IGNORE INTO recent_views (id, user_id, entity_type, entity_id, project_id, display_title) VALUES (?, ?, 'test_plan', ?, ?, 'Plan')",
      [createId(), actorId, plan.id, projectId],
    )
    await plans.recyclePlan({ actorId, projectId, planId: plan.id })

    const result = await plans.purgePlanNow(actorId, projectId, plan.id)
    assert.equal(result.deleted, true)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_plans WHERE id = ?', [plan.id]), 0)
    assert.equal(await count("SELECT COUNT(*) AS n FROM report_shares WHERE scope_type = 'plan' AND scope_id = ?", [plan.id]), 0)
    assert.equal(await count("SELECT COUNT(*) AS n FROM recent_views WHERE entity_type = 'test_plan' AND entity_id = ?", [plan.id]), 0)
    assert.equal((await one<{ p: string | null }>('SELECT test_plan_id AS p FROM test_runs WHERE id = ?', [run.id])).p, null)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id = ?', [run.id]), 1)
  })

  it('a folder purge deletes the recycled subtree and re-parents a live child to the root', async () => {
    const parent = await cases.createFolder({ actorId, projectId, name: `Purge parent ${stamp}` })
    const recycledChild = await cases.createFolder({ actorId, projectId, name: 'Recycled child', parentId: parent.id })
    const liveChild = await cases.createFolder({ actorId, projectId, name: 'Live child', parentId: parent.id })
    await cases.recycleFolder({ actorId, projectId, folderId: parent.id })
    // A folder moved in after the recycle: live under a recycled parent.
    await pool!.query('UPDATE folders SET recycled_at = NULL, recycled_by = NULL WHERE id = ?', [liveChild.id])

    const result = await cases.purgeFolderNow(actorId, projectId, parent.id)
    assert.deepEqual(result, { entityType: 'folder', purgedCount: 2, deleted: true })
    assert.equal(await count('SELECT COUNT(*) AS n FROM folders WHERE id IN (?, ?)', [parent.id, recycledChild.id]), 0)
    assert.equal((await one<{ p: string | null }>('SELECT parent_id AS p FROM folders WHERE id = ?', [liveChild.id])).p, null)
    const audit = await one<{ metadata: { reparentedFolderIds: string[] } }>(
      "SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'folder.purged'",
      [parent.id],
    )
    assert.deepEqual(audit.metadata.reparentedFolderIds, [liveChild.id])
  })

  it('flag off: a case and a run end archived with recycled_at NULL and keep their rows and objects', async () => {
    process.env.ALLOW_TRUE_PURGE = ''
    const c = await newCase()
    const key = await attach('test_case', c.id)
    await cases.recycleCase({ actorId, projectId, caseId: c.id })
    const caseResult = await cases.purgeCaseNow(actorId, projectId, c.id)
    assert.equal(caseResult.deleted, false)
    const caseRow = await one<{ a: number; r: Date | null }>('SELECT is_archived AS a, recycled_at AS r FROM test_cases WHERE id = ?', [c.id])
    assert.equal(Number(caseRow.a), 1)
    assert.equal(caseRow.r, null)
    assert.equal(await objectExists(key), true)
    assert.equal(await auditCount(c.id, 'case.purged'), 1)

    const run = await runs.createRun({ projectId, createdBy: actorId, name: 'Flag off run', caseIds: [(await newCase()).id] })
    await runs.recycleRun({ actorId, projectId, runId: run.id })
    const runResult = await runs.purgeRunNow(actorId, projectId, run.id)
    assert.equal(runResult.deleted, false)
    const runRow = await one<{ s: string; r: Date | null }>('SELECT status AS s, recycled_at AS r FROM test_runs WHERE id = ?', [run.id])
    assert.deepEqual(runRow, { s: 'archived', r: null })
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id = ?', [run.id]), 1)
    assert.equal(await auditCount(run.id, 'run.purged'), 1)
  })

  it('S3 down: a case purge still deletes the rows; the keys come back failed and logged', async () => {
    const c = await newCase()
    const key = await attach('test_case', c.id)
    await cases.recycleCase({ actorId, projectId, caseId: c.id })
    const saved = process.env.S3_ENDPOINT
    process.env.S3_ENDPOINT = 'http://127.0.0.1:9'
    try {
      const result = await cases.purgeCaseNow(actorId, projectId, c.id)
      assert.equal(result.deleted, true)
    } finally {
      process.env.S3_ENDPOINT = saved
    }
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_cases WHERE id = ?', [c.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM attachments_metadata WHERE entity_id = ?', [c.id]), 0)
    // The object is an orphan now, never a broken row; tidy it.
    assert.equal(await objectExists(key), true)
    await s3.deleteObject(key)
  })

  it('restore works on items recycled 60 days ago, for all four entity types', async () => {
    const c = await newCase()
    const folder = await cases.createFolder({ actorId, projectId, name: `Old folder ${stamp}` })
    const plan = await plans.createPlan({ actorId, projectId, title: 'Old plan', caseIds: [] })
    const run = await runs.createRun({ projectId, createdBy: actorId, name: 'Old run', caseIds: [(await newCase()).id] })
    await cases.recycleCase({ actorId, projectId, caseId: c.id })
    await cases.recycleFolder({ actorId, projectId, folderId: folder.id })
    await plans.recyclePlan({ actorId, projectId, planId: plan.id })
    await runs.recycleRun({ actorId, projectId, runId: run.id })
    for (const table of ['test_cases', 'folders', 'test_plans', 'test_runs']) {
      await pool!.query(`UPDATE ${table} SET recycled_at = NOW() - INTERVAL 60 DAY WHERE id IN (?, ?, ?, ?)`, [
        c.id,
        folder.id,
        plan.id,
        run.id,
      ])
    }
    await cases.restoreCase({ actorId, projectId, caseId: c.id })
    await cases.restoreFolder({ actorId, projectId, folderId: folder.id })
    await plans.restorePlan({ actorId, projectId, planId: plan.id })
    await runs.restoreRun({ actorId, projectId, runId: run.id })
    for (const [table, id] of [
      ['test_cases', c.id],
      ['folders', folder.id],
      ['test_plans', plan.id],
      ['test_runs', run.id],
    ] as const) {
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE id = ? AND recycled_at IS NULL`, [id]), 1, table)
    }
  })

  /**
   * A recycled run of `n` run cases: two real cases (one whose only Passed result is in this
   * run, one Failed with an execution comment, a result attachment and a step attachment),
   * and n − 2 bulk-inserted cases and run cases.
   */
  async function bigRun(n: number, name: string) {
    const { updateCaseResult } = await import('./ExecutionService')
    const { addRunCaseComment } = await import('./RunCommentService')
    const onlyHere = await newCase(`${name} only here`)
    const second = await newCase(`${name} second`)
    const run = await runs.createRun({ projectId, createdBy: actorId, name, caseIds: [onlyHere.id, second.id] })
    const runCaseOf = async (caseId: string) =>
      (await one<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ? AND test_case_id = ?', [run.id, caseId])).id
    const rc1 = await runCaseOf(onlyHere.id)
    const rc2 = await runCaseOf(second.id)
    await updateCaseResult({ projectId, testRunId: run.id, testRunCaseId: rc1, actorId, status: 'pass' })
    await updateCaseResult({ projectId, testRunId: run.id, testRunCaseId: rc2, actorId, status: 'fail', comment: 'broken' })
    const comment = await addRunCaseComment({ projectId, testRunId: run.id, testRunCaseId: rc2, actorId, content: 'Big run comment' })
    const snap = await one<{ id: string }>('SELECT id FROM run_case_step_snapshots WHERE test_run_case_id = ? LIMIT 1', [rc1])
    const keys = [await attach('run_step_result', snap.id), await attach('test_run_case', rc2), await attachToComment(comment.id)]
    const tag = (++seq).toString(36)
    for (let start = 0; start < n - 2; start += 500) {
      const caseRows: unknown[][] = []
      const runCaseRows: unknown[][] = []
      for (let i = start; i < Math.min(n - 2, start + 500); i++) {
        const caseId = createId()
        const ref = `B${tag}-${i}`
        caseRows.push([caseId, ref, projectId, `Bulk ${i}`, i])
        runCaseRows.push([createId(), run.id, caseId, ref, `Bulk ${i}`, 'medium', 'functional', i + 2])
      }
      await pool!.query('INSERT INTO test_cases (id, case_ref, project_id, title, position) VALUES ?', [caseRows])
      await pool!.query(
        'INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, position) VALUES ?',
        [runCaseRows],
      )
    }
    await runs.recycleRun({ actorId, projectId, runId: run.id })
    return { run, onlyHere, rc1, rc2, snap: snap.id, comment: comment.id, keys }
  }

  async function drainUntilDone(jobId: string): Promise<string> {
    const { drainBulkJobs } = await import('./BulkJobService')
    for (let i = 0; i < 10; i++) {
      await drainBulkJobs({ limit: 1 })
      const job = await one<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [jobId])
      if (job.status === 'succeeded' || job.status === 'failed') return job.status
    }
    return 'unfinished'
  }

  it('a run of 1,200 run cases is purged by a run_purge job, hidden and refused while it runs (D-a)', async () => {
    const big = await bigRun(1200, 'Job run')
    const result = await runs.purgeRunNow(actorId, projectId, big.run.id)
    assert.equal(result.deleted, true)
    assert.ok(result.jobId, 'a job id')
    const job = await one<{ job_type: string; result_entity_id: string; status: string }>(
      'SELECT job_type, result_entity_id, status FROM bulk_jobs WHERE id = ?',
      [result.jobId],
    )
    assert.deepEqual(job, { job_type: 'run_purge', result_entity_id: big.run.id, status: 'queued' })
    assert.equal(await auditCount(big.run.id, 'run.purge_started'), 1)
    assert.equal((await runs.listRunsInRecycleBin(projectId)).some((r) => r.entityId === big.run.id), false)
    await assert.rejects(runs.restoreRun({ actorId, projectId, runId: big.run.id }), { code: 'RUN_PURGING', message: 'This run is being permanently deleted.' })
    await assert.rejects(runs.purgeRunNow(actorId, projectId, big.run.id), { code: 'RUN_PURGING' })

    assert.equal(await drainUntilDone(result.jobId!), 'succeeded')
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_runs WHERE id = ?', [big.run.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id = ?', [big.run.id]), 0)
    for (const table of ['run_step_results', 'run_execution_comments']) {
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE test_run_case_id IN (?, ?)`, [big.rc1, big.rc2]), 0, table)
    }
    assert.equal(await count('SELECT COUNT(*) AS n FROM attachments_metadata WHERE entity_id IN (?, ?, ?)', [big.snap, big.rc2, big.comment]), 0)
    for (const key of big.keys) assert.equal(await objectExists(key), false)
    assert.equal(await count("SELECT COUNT(*) AS n FROM report_shares WHERE scope_type = 'run' AND scope_id = ?", [big.run.id]), 0)
    assert.equal((await one<{ r: string }>('SELECT last_result AS r FROM test_cases WHERE id = ?', [big.onlyHere.id])).r, 'not_run')
    const purged = await one<{ metadata: { jobId: string; caseCount: number } }>(
      "SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'run.purged'",
      [big.run.id],
    )
    assert.equal(purged.metadata.jobId, result.jobId)
    assert.equal(purged.metadata.caseCount, 1200)
    const note = await one<{ type: string; title: string }>('SELECT type, title FROM notifications WHERE bulk_job_id = ?', [result.jobId])
    assert.equal(note.type, 'job_succeeded')
    assert.match(note.title, /^Test run RUN-\d+ permanently deleted$/)
  })

  it('a run of 999 run cases purges inline, with no job', async () => {
    const big = await bigRun(999, 'Inline run')
    const result = await runs.purgeRunNow(actorId, projectId, big.run.id)
    assert.deepEqual(result, { entityType: 'test_run', purgedCount: 1, deleted: true })
    assert.equal(await count("SELECT COUNT(*) AS n FROM bulk_jobs WHERE job_type = 'run_purge' AND result_entity_id = ?", [big.run.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_runs WHERE id = ?', [big.run.id]), 0)
  })

  it('flag off: a run of 1,200 run cases ends archived, with no job', async () => {
    process.env.ALLOW_TRUE_PURGE = ''
    const big = await bigRun(1200, 'Flag off big run')
    const result = await runs.purgeRunNow(actorId, projectId, big.run.id)
    assert.deepEqual(result, { entityType: 'test_run', purgedCount: 1, deleted: false })
    assert.equal(await count("SELECT COUNT(*) AS n FROM bulk_jobs WHERE job_type = 'run_purge' AND result_entity_id = ?", [big.run.id]), 0)
    const runRow = await one<{ s: string; r: Date | null }>('SELECT status AS s, recycled_at AS r FROM test_runs WHERE id = ?', [big.run.id])
    assert.deepEqual(runRow, { s: 'archived', r: null })
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id = ?', [big.run.id]), 1200)
  })

  it('a run of 21,000 run cases gives the drain back after 20 pages, then finishes (BUG-318)', async () => {
    const { drainBulkJobs } = await import('./BulkJobService')
    const { RUN_PURGE_PAGES_PER_DISPATCH } = await import('./RunPurgeService')
    const big = await bigRun(21000, 'Sliced run')
    const result = await runs.purgeRunNow(actorId, projectId, big.run.id)
    assert.ok(result.jobId)
    const first = await drainBulkJobs({ limit: 1 })
    assert.equal(first.continued, 1)
    const job = await one<{ status: string; attempts: number; deleted: number }>(
      "SELECT status, attempts, JSON_EXTRACT(progress_payload, '$.runPurge.runCasesDeleted') AS deleted FROM bulk_jobs WHERE id = ?",
      [result.jobId],
    )
    assert.deepEqual(job, { status: 'queued', attempts: 0, deleted: RUN_PURGE_PAGES_PER_DISPATCH * 1000 })
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id = ?', [big.run.id]), 1000)
    assert.equal(await drainUntilDone(result.jobId!), 'succeeded')
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_runs WHERE id = ?', [big.run.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id = ?', [big.run.id]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM attachments_metadata WHERE entity_id IN (?, ?, ?)', [big.snap, big.rc2, big.comment]), 0)
    for (const key of big.keys) assert.equal(await objectExists(key), false)
    assert.equal((await one<{ r: string }>('SELECT last_result AS r FROM test_cases WHERE id = ?', [big.onlyHere.id])).r, 'not_run')
    const purged = await one<{ caseCount: number; jobId: string }>(
      "SELECT JSON_EXTRACT(metadata, '$.caseCount') AS caseCount, JSON_EXTRACT(metadata, '$.jobId') AS jobId FROM audit_log WHERE entity_id = ? AND action = 'run.purged'",
      [big.run.id],
    )
    assert.deepEqual(purged, { caseCount: 21000, jobId: result.jobId })
  })
})
