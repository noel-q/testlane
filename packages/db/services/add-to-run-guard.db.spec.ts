/**
 * BUG-272: while a bulk_add_to_run job is queued or running on a run, every other add to that run is refused
 * (409 JOB_IN_PROGRESS); the job's own adds pass with `exceptJobId`. Jobs are inserted as rows the drain never
 * claims. Creates its own project, cases and runs and removes them. Writes data, so it runs only on a disposable
 * database (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/add-to-run-guard.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('an add-to-run job holds its run (BUG-272)', { skip }, () => {
  let runs: typeof import('./TestRunService')
  const stamp = Date.now().toString(36)
  let projectId = ''
  let runR = ''
  let runS = ''
  const caseIds: string[] = []

  async function job(runId: string, status = 'queued'): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, attempts)
       VALUES (?, ?, ?, 'bulk_add_to_run', ?, ?, 1, 0)`,
      [id, projectId, SEED_ADMIN_ID, JSON.stringify({ runId, caseIds: [caseIds[2]] }), status],
    )
    return id
  }
  const setStatus = (id: string, status: string) => pool!.query('UPDATE bulk_jobs SET status = ? WHERE id = ?', [status, id])
  const add = (runId: string, ids: string[], exceptJobId?: string) =>
    runs.addCasesToRun({ actorId: SEED_ADMIN_ID, projectId, runId, caseIds: ids, exceptJobId })
  const refused = (fn: () => Promise<unknown>) =>
    assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === 'JOB_IN_PROGRESS')

  before(async () => {
    runs = await import('./TestRunService')
    const { createProject } = await import('./ProjectService')
    const { createCase } = await import('./TestCaseService')
    const slug = `spec-addguard-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    for (let i = 1; i <= 4; i++) {
      caseIds.push((await createCase({ actorId: SEED_ADMIN_ID, projectId, title: `Guard case ${i}` })).id)
    }
    const create = async (name: string) =>
      (await runs.createRun({ projectId, createdBy: SEED_ADMIN_ID, name, caseIds: [caseIds[0]] })).id
    runR = await create('Run R')
    runS = await create('Run S')
  })

  after(async () => {
    if (projectId) {
      await pool!.query('DELETE FROM bulk_jobs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_runs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    // The pool ends after the last describe (BUG-365's, below).
  })

  it('a queued job on R refuses addCasesToRun and both previews for R', async () => {
    const id = await job(runR)
    try {
      await refused(() => add(runR, [caseIds[1]]))
      await refused(() => runs.previewAddCasesToRun({ actorId: SEED_ADMIN_ID, projectId, runId: runR, caseIds: [caseIds[1]] }))
      await refused(() =>
        runs.previewAddSelectionToRun({ actorId: SEED_ADMIN_ID, projectId, runId: runR, selection: { scopes: [], includeIds: [caseIds[1]], excludeIds: [] } }),
      )
      await refused(() => runs.assertCanAddToRun(SEED_ADMIN_ID, projectId, runR))
    } finally {
      await setStatus(id, 'succeeded')
    }
  })

  it("the job's own adds pass with exceptJobId", async () => {
    const id = await job(runR, 'running')
    try {
      const result = await add(runR, [caseIds[2]], id)
      assert.equal(result.addedCount, 1)
    } finally {
      await setStatus(id, 'succeeded')
    }
  })

  it('a job on another run does not refuse R', async () => {
    const id = await job(runS)
    try {
      await runs.assertCanAddToRun(SEED_ADMIN_ID, projectId, runR)
      await refused(() => runs.assertCanAddToRun(SEED_ADMIN_ID, projectId, runS))
    } finally {
      await setStatus(id, 'succeeded')
    }
  })

  it('a succeeded or failed job does not refuse', async () => {
    await job(runR, 'succeeded')
    await job(runR, 'failed')
    const result = await add(runR, [caseIds[3]])
    assert.equal(result.addedCount, 1)
  })
})

/**
 * BUG-365: while a bulk_add_to_run job is queued or running on a run, Delete (recycleRun) and Purge (purgeRunNow,
 * enqueueRunPurge) refuse with 409 JOB_IN_PROGRESS; an add whose run was sent to the Recycle Bin or deleted since it
 * began stops at its next chunk, and as a job fails for good after one attempt, its rows taken back.
 */
describe('an add-to-run job holds its run against Delete and Purge (BUG-365)', { skip }, () => {
  let runs: typeof import('./TestRunService')
  let bulk: typeof import('./BulkJobService')
  const stamp = Date.now().toString(36)
  let projectId = ''
  const caseIds: string[] = []
  const savedFlag = process.env.ALLOW_TRUE_PURGE

  const query = async <T>(text: string, params: unknown[]): Promise<T[]> => (await pool!.query(text, params))[0] as T[]
  const count = async (text: string, params: unknown[]) => Number((await query<{ c: number }>(text, params))[0]!.c)
  const runCaseCount = (runId: string) => count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [runId])
  const recycledAt = async (runId: string) =>
    (await query<{ recycled_at: Date | null }>('SELECT recycled_at FROM test_runs WHERE id = ?', [runId]))[0]?.recycled_at ?? null
  const newRun = async (name: string) => (await runs.createRun({ projectId, createdBy: SEED_ADMIN_ID, name, caseIds: [caseIds[0]!] })).id

  /** A hand-made add job row on `runId` (`ready = 0`, so no drain claims it unless asked). */
  async function addJob(runId: string, status: string, ids: string[] = [caseIds[1]!], ready = 0): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, attempts)
       VALUES (?, ?, ?, 'bulk_add_to_run', ?, ?, ?, 0)`,
      [id, projectId, SEED_ADMIN_ID, JSON.stringify({ runId, caseIds: ids }), status, ready],
    )
    return id
  }
  const setStatus = (id: string, status: string) => pool!.query('UPDATE bulk_jobs SET status = ? WHERE id = ?', [status, id])
  const isJobInProgress = (err: unknown) =>
    (err as { code?: string }).code === 'JOB_IN_PROGRESS' &&
    (err as Error).message === 'Cases are still being added to this run. Try again when that job finishes.'

  before(async () => {
    runs = await import('./TestRunService')
    bulk = await import('./BulkJobService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-addhold-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    // 2,600 cases by SQL: three chunks of an add, and runs over 1,000 run cases.
    const rows: unknown[][] = []
    for (let i = 0; i < 2600; i += 1) {
      const id = createId()
      caseIds.push(id)
      rows.push([id, `AH${stamp}-${i}`, projectId, `Hold case ${i}`, i])
    }
    for (let i = 0; i < rows.length; i += 1000) {
      await pool!.query('INSERT INTO test_cases (id, case_ref, project_id, title, position) VALUES ?', [rows.slice(i, i + 1000)])
    }
    process.env.ALLOW_TRUE_PURGE = 'true'
  })

  after(async () => {
    if (savedFlag === undefined) delete process.env.ALLOW_TRUE_PURGE
    else process.env.ALLOW_TRUE_PURGE = savedFlag
    if (projectId) {
      await pool!.query('DELETE FROM bulk_jobs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_runs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM notifications WHERE project_id = ?', [projectId]).catch(() => undefined)
      await pool!.query('DELETE FROM ref_counters WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    await pool?.end()
  })

  it('Delete is refused while an add job is queued, then running; R is unchanged', async () => {
    const r = await newRun('Hold R')
    const job = await addJob(r, 'queued')
    await assert.rejects(runs.recycleRun({ actorId: SEED_ADMIN_ID, projectId, runId: r }), isJobInProgress)
    await setStatus(job, 'running')
    await assert.rejects(runs.recycleRun({ actorId: SEED_ADMIN_ID, projectId, runId: r }), isJobInProgress)
    assert.equal(await recycledAt(r), null)
    const [row] = await query<{ status: string }>('SELECT status FROM test_runs WHERE id = ?', [r])
    assert.equal(row!.status, 'active')
    await setStatus(job, 'succeeded')
  })

  it('with the add job succeeded or failed, Delete sends the run to the Recycle Bin as before', async () => {
    for (const status of ['succeeded', 'failed']) {
      const r = await newRun(`Hold ${status}`)
      await addJob(r, status)
      await runs.recycleRun({ actorId: SEED_ADMIN_ID, projectId, runId: r })
      assert.ok(await recycledAt(r), `recycled with a ${status} job`)
    }
  })

  it('Purge (below and above 1,000 run cases) and enqueueRunPurge refuse while an add job is live; no run_purge job', async () => {
    const { enqueueRunPurge } = await import('./RunPurgeService')
    const small = await newRun('Purge small')
    const large = await newRun('Purge large')
    // 1,200 run cases for the large one, by SQL (the snapshot columns as purge-final.db.spec.ts writes them).
    const runCaseRows = caseIds.slice(1, 1201).map((caseId, i) => [createId(), large, caseId, `AH-${i}`, `Hold case ${i}`, 'medium', 'functional', i + 2])
    await pool!.query(
      'INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, position) VALUES ?',
      [runCaseRows],
    )
    assert.equal(await runCaseCount(large), 1201)
    for (const r of [small, large]) await runs.recycleRun({ actorId: SEED_ADMIN_ID, projectId, runId: r })
    const jobs = [await addJob(small, 'queued'), await addJob(large, 'running')]
    await assert.rejects(runs.purgeRunNow(SEED_ADMIN_ID, projectId, small), isJobInProgress)
    await assert.rejects(runs.purgeRunNow(SEED_ADMIN_ID, projectId, large), isJobInProgress)
    await assert.rejects(enqueueRunPurge({ actorId: SEED_ADMIN_ID, projectId, runId: large, caseCount: 1201 }), isJobInProgress)
    for (const r of [small, large]) assert.ok(await recycledAt(r), 'still there, in the bin')
    assert.equal(await runCaseCount(large), 1201)
    assert.equal(await count("SELECT COUNT(*) AS c FROM bulk_jobs WHERE project_id = ? AND job_type = 'run_purge'", [projectId]), 0)
    for (const job of jobs) await setStatus(job, 'succeeded')
  })

  it('an add of 2,500 cases stops at the chunk after its run went to the Recycle Bin (RUN_IN_RECYCLE_BIN)', async () => {
    const r = await newRun('Chunk recycled')
    await assert.rejects(
      runs.addCasesToRun({
        actorId: SEED_ADMIN_ID,
        projectId,
        runId: r,
        caseIds: caseIds.slice(1, 2501),
        onChunk: async (done) => {
          if (done === 1000) await pool!.query('UPDATE test_runs SET recycled_at = NOW(), recycled_by = ? WHERE id = ?', [SEED_ADMIN_ID, r])
        },
      }),
      (err: unknown) => (err as { code?: string }).code === 'RUN_IN_RECYCLE_BIN',
    )
    assert.equal(await runCaseCount(r), 1 + 1000, 'its first case and the first chunk only')
  })

  it('the same add whose run was deleted stops with RUN_NOT_FOUND', async () => {
    const r = await newRun('Chunk deleted')
    await assert.rejects(
      runs.addCasesToRun({
        actorId: SEED_ADMIN_ID,
        projectId,
        runId: r,
        caseIds: caseIds.slice(1, 2501),
        onChunk: async (done) => {
          if (done === 1000) await pool!.query('DELETE FROM test_runs WHERE id = ?', [r])
        },
      }),
      (err: unknown) => (err as { code?: string }).code === 'RUN_NOT_FOUND',
    )
    assert.equal(await runCaseCount(r), 0)
  })

  it('a real add job whose run is recycled after its first chunk fails for good after one attempt, its adds taken back', async () => {
    const r = await newRun('Job recycled')
    const job = await addJob(r, 'queued', caseIds.slice(1, 2501), 1)
    const drained = bulk.drainBulkJobs({ limit: 1 })
    // Recycle the run as soon as the first chunk's progress lands (a direct UPDATE stands in for Delete's race).
    let recycled = false
    for (let i = 0; i < 400 && !recycled; i += 1) {
      const [row] = await query<{ processed: number | null; status: string }>(
        "SELECT JSON_EXTRACT(progress_payload, '$.processed') AS processed, status FROM bulk_jobs WHERE id = ?",
        [job],
      )
      if (Number(row?.processed ?? 0) >= 1000) {
        await pool!.query('UPDATE test_runs SET recycled_at = NOW(), recycled_by = ? WHERE id = ?', [SEED_ADMIN_ID, r])
        recycled = true
      } else if (row?.status !== 'running' && row?.status !== 'queued') break
      else await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await drained
    assert.ok(recycled, 'the run was recycled while the job ran')
    const [row] = await query<{ status: string; attempts: number; last_error: string }>(
      'SELECT status, attempts, last_error FROM bulk_jobs WHERE id = ?',
      [job],
    )
    assert.equal(row!.status, 'failed')
    assert.equal(row!.attempts, 1)
    assert.equal(row!.last_error, 'The run was moved to the Recycle Bin or deleted before the job finished; no more cases were added.')
    assert.equal(await runCaseCount(r), 1, 'only the run case from before the job')
  })
})
