/**
 * The drain's own bookkeeping. BUG-345: a job this drain claimed that another drain's sweep put back in the queue
 * (unclaimed) is taken back and run, not skipped; a job another drain holds is still skipped (BUG-325). BUG-205: a
 * drain whose claim took its whole limit chains another, and a job a failed attempt re-queued waits for a later
 * drain instead of being retried by the same chain. BUG-374: a drain ends (re-queues, succeeds, fails) only a job
 * whose claim it still holds; a job another drain took back and claimed, or the lease sweep failed, is left as it is.
 * Rows are
 * written by hand, as bulk-job-lease.db.spec.ts writes them. Writes data, so it runs only on a disposable database
 * (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test --test-concurrency=1 services/bulk-job-drain.db.spec.ts
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type JobRow = { status: string; locked_by: string | null; attempts: number; ready: number }

describe('bulk job drain (BUG-345, BUG-205, BUG-374)', { skip }, () => {
  let bulk: typeof import('./BulkJobService')
  const stamp = Date.now().toString(36)
  const jobIds: string[] = []
  let projectId = ''
  let planId = ''

  const query = async <T>(text: string, params: unknown[]): Promise<T[]> => (await pool!.query(text, params))[0] as T[]
  const row = async (id: string) =>
    (await query<JobRow>('SELECT status, locked_by, attempts, ready FROM bulk_jobs WHERE id = ?', [id]))[0]

  /** A hand-written job row: `status`, owner `worker`, `ready` and `attempts` as given, lease 1 minute old. */
  async function job(opts: { status: string; worker: string | null; ready: 0 | 1; attempts: number }): Promise<string> {
    const id = createId()
    jobIds.push(id)
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, attempts, locked_by, locked_at, started_at)
       VALUES (?, ?, ?, 'plan_set_cases', '{}', ?, ?, ?, ?, IF(? IS NULL, NULL, NOW() - INTERVAL 1 MINUTE), NOW())`,
      [id, projectId, SEED_ADMIN_ID, opts.status, opts.ready, opts.attempts, opts.worker, opts.worker],
    )
    return id
  }

  before(async () => {
    bulk = await import('./BulkJobService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-drain-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    const { createPlan } = await import('./TestPlanService')
    planId = (await createPlan({ actorId: SEED_ADMIN_ID, projectId, title: `spec-drain-plan-${stamp}` })).id
  })

  /** A ready plan_set_cases job through the service; `fail` leaves out caseIds, a plain (retryable) error. */
  async function readyJob(fail = false): Promise<string> {
    const payload = fail ? { planId } : { planId, caseIds: [] }
    const { id } = await bulk.enqueueBulkJob({ projectId, actorId: SEED_ADMIN_ID, jobType: 'plan_set_cases', payload })
    jobIds.push(id)
    return id
  }

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    if (projectId) {
      const { clearProjectContentData } = await import('../src/seed/clear')
      const { db } = await import('../src/index')
      await clearProjectContentData(db as never, [projectId])
      await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM ref_counters WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    await pool?.end()
  })

  describe('holdOrRetake (BUG-345)', () => {
    it('takes back a queued, ready row another drain re-queued, without charging an attempt', async () => {
      const worker = `spec-drain-a:${createId()}`
      const id = await job({ status: 'queued', worker: null, ready: 1, attempts: 1 })
      assert.equal(await bulk.holdOrRetakeForTests(id, worker), 'retaken')
      assert.deepEqual(await row(id), { status: 'running', locked_by: worker, attempts: 1, ready: 1 })
    })

    it("skips a row another drain runs, and leaves it alone", async () => {
      const other = `spec-drain-b:${createId()}`
      const id = await job({ status: 'running', worker: other, ready: 1, attempts: 2 })
      assert.equal(await bulk.holdOrRetakeForTests(id, `spec-drain-a:${createId()}`), 'skip')
      assert.deepEqual(await row(id), { status: 'running', locked_by: other, attempts: 2, ready: 1 })
    })

    it('answers held for a row this drain holds', async () => {
      const worker = `spec-drain-a:${createId()}`
      const id = await job({ status: 'running', worker, ready: 1, attempts: 1 })
      assert.equal(await bulk.holdOrRetakeForTests(id, worker), 'held')
      assert.deepEqual(await row(id), { status: 'running', locked_by: worker, attempts: 1, ready: 1 })
    })

    it('skips a finished row and a queued row still staging (ready = 0), and leaves both alone', async () => {
      const worker = `spec-drain-a:${createId()}`
      const done = await job({ status: 'succeeded', worker: null, ready: 1, attempts: 1 })
      const staging = await job({ status: 'queued', worker: null, ready: 0, attempts: 0 })
      assert.equal(await bulk.holdOrRetakeForTests(done, worker), 'skip')
      assert.equal(await bulk.holdOrRetakeForTests(staging, worker), 'skip')
      assert.deepEqual(await row(done), { status: 'succeeded', locked_by: null, attempts: 1, ready: 1 })
      assert.deepEqual(await row(staging), { status: 'queued', locked_by: null, attempts: 0, ready: 0 })
    })
  })

  describe('the chain after a full claim (BUG-205)', () => {
    it('one kick runs a burst of 23 jobs; a job that failed an attempt is tried once, not three times', async () => {
      const failing = await readyJob(true)
      const burst: string[] = []
      for (let i = 0; i < 23; i += 1) burst.push(await readyJob())
      await bulk.kickDrainBulkJobs()
      const statuses = await query<{ status: string; n: number }>(
        'SELECT status, COUNT(*) AS n FROM bulk_jobs WHERE id IN (?) GROUP BY status',
        [burst],
      )
      assert.deepEqual(statuses.map((r) => ({ status: r.status, n: Number(r.n) })), [{ status: 'succeeded', n: 23 }])
      const f = await row(failing)
      assert.equal(f.status, 'queued')
      assert.equal(f.attempts, 1, 'the chain tried it once and left it to the next drain')
      // Keep it off later drains (this file's and the lane's).
      await pool!.query('UPDATE bulk_jobs SET ready = 0 WHERE id = ?', [failing])
    })

    it('a drain leaves out excludeIds and says when its claim was full', async () => {
      const x = await readyJob()
      const a = await readyJob()
      const b = await readyJob()
      const result = await bulk.drainBulkJobs({ limit: 2, excludeIds: [x] })
      assert.equal(result.claimed, 2)
      assert.equal(result.full, true)
      assert.deepEqual(result.requeuedIds, [])
      assert.equal((await row(a)).status, 'succeeded')
      assert.equal((await row(b)).status, 'succeeded')
      assert.deepEqual(await row(x), { status: 'queued', locked_by: null, attempts: 0, ready: 1 })
      // A drain that claims fewer than its limit isn't full.
      const rest = await bulk.drainBulkJobs({ limit: 2 })
      assert.equal(rest.full, false)
      assert.equal((await row(x)).status, 'succeeded')
    })
  })

  describe('a drain ends only a claim it still holds (BUG-374)', () => {
    type EndRow = {
      status: string
      locked_by: string | null
      attempts: number
      finished_at: Date | null
      last_error: string | null
      progress_payload: unknown
      chunks: number
    }
    const endRow = async (id: string): Promise<EndRow> => {
      const [r] = await query<EndRow>(
        `SELECT status, locked_by, attempts, finished_at, last_error, progress_payload,
                (SELECT COUNT(*) FROM bulk_job_chunks c WHERE c.job_id = j.id) AS chunks
           FROM bulk_jobs j WHERE id = ?`,
        [id],
      )
      return { ...r!, chunks: Number(r!.chunks), progress_payload: typeof r!.progress_payload === 'string' ? JSON.parse(r!.progress_payload) : r!.progress_payload }
    }

    /** A job drain `worker` holds (lease `minutesAgo` old, attempts 1, `ready = 0` so no claim runs it), with one chunk. */
    async function claimedJob(worker: string, minutesAgo: number): Promise<string> {
      const id = createId()
      jobIds.push(id)
      await pool!.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, progress_payload, status, ready, attempts, locked_by, locked_at, started_at)
         VALUES (?, ?, ?, 'plan_set_cases', '{}', '{"phase":"spec"}', 'running', 0, 1, ?, NOW() - INTERVAL ? MINUTE, NOW())`,
        [id, projectId, SEED_ADMIN_ID, worker, minutesAgo],
      )
      await pool!.query(`INSERT INTO bulk_job_chunks (id, job_id, chunk_index, payload) VALUES (?, ?, 0, '{"rows":[]}')`, [createId(), id])
      return id
    }

    const ends = [
      { kind: 'continue' },
      { kind: 'succeeded', resultEntityId: null, progress: { phase: 'done' } },
      { kind: 'failed', message: 'spec: failed for good', terminal: true },
      { kind: 'failed', message: 'spec: try again', terminal: false },
    ] as const

    it('drain A still holds the claim: each end is written', async () => {
      const a = `spec-drain-a:${createId()}`
      const [cont, ok, dead, retry] = [await claimedJob(a, 1), await claimedJob(a, 1), await claimedJob(a, 1), await claimedJob(a, 1)]
      assert.equal(await bulk.endClaimForTests(cont, a, ends[0]), true)
      assert.equal(await bulk.endClaimForTests(ok, a, ends[1]), true)
      assert.equal(await bulk.endClaimForTests(dead, a, ends[2]), true)
      assert.equal(await bulk.endClaimForTests(retry, a, ends[3]), true)

      const c = await endRow(cont)
      assert.deepEqual([c.status, c.locked_by, c.attempts, c.chunks], ['queued', null, 0, 1])
      const o = await endRow(ok)
      assert.deepEqual([o.status, o.locked_by, o.chunks], ['succeeded', null, 0])
      assert.ok(o.finished_at)
      const d = await endRow(dead)
      assert.deepEqual([d.status, d.last_error, d.chunks], ['failed', 'spec: failed for good', 0])
      assert.ok(d.finished_at)
      const r = await endRow(retry)
      assert.deepEqual([r.status, r.last_error, r.finished_at, r.chunks], ['queued', 'spec: try again', null, 1])
    })

    it("drain B took the job back and claimed it: A's end changes nothing", async () => {
      const a = `spec-drain-a:${createId()}`
      const b = `spec-drain-b:${createId()}`
      const jobs = [await claimedJob(a, 11), await claimedJob(a, 11), await claimedJob(a, 11), await claimedJob(a, 11)]
      // B's sweep puts all four back in the queue (claim cleared); `ready = 0` keeps B's own claim off them ...
      await bulk.drainBulkJobs({ workerId: b, limit: 1 })
      for (const id of jobs) assert.deepEqual([(await endRow(id)).status, (await endRow(id)).locked_by], ['queued', null])
      // ... so B claims each by hand, with the claim's own SQL narrowed to the row.
      for (const id of jobs) {
        await pool!.query(
          `UPDATE bulk_jobs SET status = 'running', locked_at = NOW(), locked_by = ?, attempts = attempts + 1,
                  started_at = COALESCE(started_at, NOW())
            WHERE id = ? AND status = 'queued'`,
          [b, id],
        )
      }
      for (const [i, id] of jobs.entries()) {
        assert.equal(await bulk.endClaimForTests(id, a, ends[i]!), false, `A's ${ends[i]!.kind} end is not written`)
        const row = await endRow(id)
        assert.deepEqual(
          [row.status, row.locked_by, row.attempts, row.finished_at, row.last_error, row.progress_payload, row.chunks],
          ['running', b, 2, null, null, { phase: 'spec' }, 1],
          `the row is as B left it after A's ${ends[i]!.kind} end`,
        )
      }
    })

    it("the lease sweep failed the job for good: A's end changes nothing", async () => {
      const a = `spec-drain-a:${createId()}`
      const id = await claimedJob(a, 1)
      // The fail sweep's end state, written by hand (no drain call, so no notification lands on the seed admin).
      await pool!.query(
        `UPDATE bulk_jobs SET status = 'failed', locked_at = NULL, locked_by = NULL,
                last_error = 'Lease expired while running', finished_at = NOW() WHERE id = ?`,
        [id],
      )
      assert.equal(await bulk.endClaimForTests(id, a, ends[1]), false)
      const row = await endRow(id)
      assert.deepEqual([row.status, row.last_error], ['failed', 'Lease expired while running'])
    })
  })
})
