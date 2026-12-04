/**
 * BUG-339 (a stopping Testlane keeps draining after SIGTERM): once `requestBulkJobStop()` is called, a drain claims
 * nothing, the kick's chain stops after the drain in hand, a slicing job gives the drain back at its next chunk,
 * and a claimed job that hadn't started goes back untouched. The jobs are automation_ingest reports (they slice by
 * chunk and need no S3). Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/bulk-job-stop.db.spec.ts
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import type { ParsedReport, ParsedTest } from '../src/automation/formats'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const many = (classname: string, from: number, to: number): ParsedTest[] =>
  Array.from({ length: to - from }, (_, i) => ({ classname, name: `t${from + i}`, status: 'pass' as const, comment: null }))
const report = (tests: ParsedTest[]): ParsedReport => ({ startedAt: null, tests, duplicates: 0, unnamed: 0 })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('bulk jobs stop on shutdown (BUG-339)', { skip }, () => {
  let bulk: typeof import('./BulkJobService')
  let job: typeof import('./AutomationIngestJob')
  const stamp = Date.now().toString(36)
  const pa = createId()

  const query = async <T>(sql: string, params: unknown[]): Promise<T[]> => (await pool!.query(sql, params))[0] as T[]
  const count = async (sql: string, params: unknown[]) => Number((await query<{ c: number }>(sql, params))[0].c)
  const jobRow = async (id: string) =>
    (await query<{ status: string; attempts: number; locked_at: Date | null; locked_by: string | null }>(
      'SELECT status, attempts, locked_at, locked_by FROM bulk_jobs WHERE id = ?',
      [id],
    ))[0]

  async function newProject(tag: string): Promise<string> {
    const { createProject } = await import('./ProjectService')
    const slug = `spec-stop-${tag}-${stamp}`
    const id = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    const [r] = await query<{ id: string }>("SELECT id FROM role_definitions WHERE org_id = ? AND is_built_in = 1 AND name = 'Project Administrator'", [SEED_ORG_ID])
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [createId(), id, pa, r.id])
    return id
  }

  async function enqueue(projectId: string, source: string, tests: number): Promise<string> {
    const { jobId } = await job.enqueueAutomationIngest({
      actorId: pa,
      projectId,
      source,
      format: 'junit',
      fields: {},
      report: report(many(`${source}.Suite`, 0, tests)),
    })
    return jobId
  }

  before(async () => {
    bulk = await import('./BulkJobService')
    job = await import('./AutomationIngestJob')
    const [viewer] = await query<{ id: string }>("SELECT id FROM role_definitions WHERE org_id = ? AND is_built_in = 1 AND name = 'Viewer'", [SEED_ORG_ID])
    await pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
      pa,
      SEED_ORG_ID,
      `spec-stop-pa-${stamp}@example.test`,
      'Spec stop PA',
      viewer.id,
    ])
  })

  afterEach(() => bulk.resetBulkJobStopForTests())

  after(async () => {
    await pool?.end()
  })

  it('once stopping, a drain claims nothing and leaves a ready job queued', async () => {
    const p = await newProject('claim')
    const jobId = await enqueue(p, 'stop-claim', 600)
    bulk.requestBulkJobStop()
    assert.equal(bulk.isBulkJobStopping(), true)
    const result = await bulk.drainBulkJobs({ limit: 20 })
    assert.deepEqual(result, { claimed: 0, succeeded: 0, failed: 0, requeued: 0, reclaimed: 0, continued: 0, full: false, requeuedIds: [] })
    assert.deepEqual(await jobRow(jobId), { status: 'queued', attempts: 0, locked_at: null, locked_by: null })
    bulk.resetBulkJobStopForTests()
    await bulk.drainBulkJobs({ limit: 20 })
    assert.equal((await jobRow(jobId)).status, 'succeeded')
  })

  it('a stop mid-job: the job yields at its next chunk, the chain stops, a waiting job goes back untouched; both finish later with no duplicates', async () => {
    const p = await newProject('chain')
    // 2,100 tests = 5 chunks: unstopped, the first drain does 4 and the chain's second drain finishes it.
    const longJob = await enqueue(p, 'stop-long', 2100)
    const waiting = await enqueue(p, 'stop-wait', 600)
    const chunksDone = () => count("SELECT COUNT(*) AS c FROM bulk_job_chunks WHERE job_id = ? AND status = 'done'", [longJob])

    const kick = bulk.kickDrainBulkJobs()
    // Stop once the first chunk has committed (the spec shares the event loop with the drain).
    for (let i = 0; i < 600 && (await chunksDone()) < 1; i++) await wait(50)
    bulk.requestBulkJobStop()
    await kick

    const doneAtStop = await chunksDone()
    assert.ok(doneAtStop >= 1 && doneAtStop < 4, `yielded early, at chunk ${doneAtStop} of 5 (an unstopped slice does 4)`)
    // The chain did not drain again: the long job is queued with its attempt given back and its done chunks kept.
    assert.deepEqual(await jobRow(longJob), { status: 'queued', attempts: 0, locked_at: null, locked_by: null })
    assert.equal(await count("SELECT COUNT(*) AS c FROM bulk_job_chunks WHERE job_id = ? AND status = 'pending'", [longJob]), 5 - doneAtStop)
    // The second job was claimed in the same drain but never started.
    assert.deepEqual(await jobRow(waiting), { status: 'queued', attempts: 0, locked_at: null, locked_by: null })
    assert.equal(await count("SELECT COUNT(*) AS c FROM bulk_job_chunks WHERE job_id = ? AND status = 'done'", [waiting]), 0)

    // The next process resumes both.
    bulk.resetBulkJobStopForTests()
    for (let i = 0; i < 10 && ((await jobRow(longJob)).status !== 'succeeded' || (await jobRow(waiting)).status !== 'succeeded'); i++) {
      await bulk.drainBulkJobs({ limit: 20 })
    }
    assert.equal((await jobRow(longJob)).status, 'succeeded')
    assert.equal((await jobRow(waiting)).status, 'succeeded')
    const [{ run }] = await query<{ run: string }>('SELECT result_entity_id AS run FROM bulk_jobs WHERE id = ?', [longJob])
    assert.equal(await count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [run]), 2100)
    assert.equal(
      await count("SELECT COUNT(DISTINCT external_id) AS c FROM test_cases WHERE project_id = ? AND external_source = 'automation' AND title LIKE 'stop-long%'", [p]),
      2100,
    )
    assert.equal(await count("SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ? AND title LIKE 'stop-long%'", [p]), 2100)
  })
})
