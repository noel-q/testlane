/**
 * BUG-339 (the lease half) and BUG-325 (waiting jobs keep their claim-time lease and can run twice): the heartbeat
 * renews every job its drain holds, and a running job whose lease is older than BULK_JOB_LEASE_MINUTES (10) is
 * taken back by the next drain. The rows are written directly (status, lease and owner set by hand, `ready = 0` so
 * no drain ever runs them). Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/bulk-job-lease.db.spec.ts
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('bulk job lease (BUG-339, BUG-325)', { skip }, () => {
  let bulk: typeof import('./BulkJobService')
  const stamp = Date.now().toString(36)
  const jobIds: string[] = []
  let projectId = ''

  const query = async <T>(sql: string, params: unknown[]): Promise<T[]> => (await pool!.query(sql, params))[0] as T[]
  const ageSeconds = async (id: string) =>
    Number((await query<{ s: number }>('SELECT TIMESTAMPDIFF(SECOND, locked_at, NOW()) AS s FROM bulk_jobs WHERE id = ?', [id]))[0].s)
  const row = async (id: string) =>
    (await query<{ status: string; locked_by: string | null }>('SELECT status, locked_by FROM bulk_jobs WHERE id = ?', [id]))[0]

  /** A job row as a drain's claim leaves it: running, locked by `worker`, its lease `minutesAgo` old. */
  async function heldJob(worker: string | null, minutesAgo: number, status = 'running'): Promise<string> {
    const id = createId()
    jobIds.push(id)
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, attempts, locked_by, locked_at, started_at)
       VALUES (?, ?, ?, 'plan_set_cases', '{}', ?, 0, 1, ?, NOW() - INTERVAL ? MINUTE, NOW())`,
      [id, projectId, SEED_ADMIN_ID, status, worker, minutesAgo],
    )
    return id
  }

  before(async () => {
    bulk = await import('./BulkJobService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-lease-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  it('the lease is 10 minutes', () => {
    assert.equal(bulk.BULK_JOB_LEASE_MINUTES, 10)
  })

  it('a beat renews every running job of the claim (the running one and those waiting), and nothing else', async () => {
    const worker = `spec-worker:${createId()}`
    const running = await heldJob(worker, 8)
    const waiting = await heldJob(worker, 8)
    const otherWorker = await heldJob(`spec-other:${createId()}`, 8)
    const finished = await heldJob(worker, 8, 'succeeded')
    await bulk.heartbeatForTests(worker)
    assert.ok((await ageSeconds(running)) <= 2, 'the running job is renewed')
    assert.ok((await ageSeconds(waiting)) <= 2, 'the job waiting its turn is renewed with it (BUG-325)')
    assert.ok((await ageSeconds(otherWorker)) >= 8 * 60 - 2, "another drain's job is left alone")
    assert.ok((await ageSeconds(finished)) >= 8 * 60 - 2, 'a job no longer running gets no new lease')
  })

  it('a drain takes back a running job whose lease is 11 minutes old, not one 9 minutes old', async () => {
    const stale = await heldJob(`spec-dead:${createId()}`, 11)
    const live = await heldJob(`spec-live:${createId()}`, 9)
    const result = await bulk.drainBulkJobs({ limit: 1 })
    assert.ok(result.reclaimed >= 1)
    assert.deepEqual(await row(stale), { status: 'queued', locked_by: null })
    assert.equal((await row(live)).status, 'running')
  })
})
