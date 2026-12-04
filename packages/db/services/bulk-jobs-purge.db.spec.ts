/**
 * Staged chunks go when a job finishes, finished jobs go after 14 days (BUG-190).
 * Writes jobs, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/bulk-jobs-purge.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('bulk job chunks and purge', { skip }, () => {
  let svc: typeof import('./BulkJobService')
  let sessions: typeof import('./ImportSessionService')
  let projectId: string
  const jobIds: string[] = []

  async function count(query: string, params: unknown[]): Promise<number> {
    const [rows] = await pool!.query(query, params)
    return Number((rows as Array<{ n: number }>)[0].n)
  }
  const chunksOf = (jobId: string) => count('SELECT COUNT(*) n FROM bulk_job_chunks WHERE job_id = ?', [jobId])
  async function jobState(jobId: string): Promise<{ status: string; attempts: number } | undefined> {
    const [rows] = await pool!.query('SELECT status, attempts FROM bulk_jobs WHERE id = ?', [jobId])
    return (rows as Array<{ status: string; attempts: number }>)[0]
  }

  before(async () => {
    svc = await import('./BulkJobService')
    sessions = await import('./ImportSessionService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-purge-${Date.now().toString(36)}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  async function stagedImport(snapshot: import('./ImportSessionService').ImportSessionSnapshot, chunks: number) {
    const job = await svc.enqueueBulkJob({
      projectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_run',
      ready: false,
      payload: { importId: snapshot.importId, totalRows: chunks, estimatedBatches: chunks, sessionSnapshot: snapshot },
    })
    jobIds.push(job.id)
    for (let chunkIndex = 0; chunkIndex < chunks; chunkIndex++) {
      await svc.appendBulkJobChunk({
        jobId: job.id,
        actorId: SEED_ADMIN_ID,
        projectId,
        chunkIndex,
        rows: [{ title: `Purge spec ${job.id} ${chunkIndex}` }],
      })
    }
    await svc.markBulkJobReady(job.id, SEED_ADMIN_ID, projectId)
    return job.id
  }

  it('deletes the chunks of a job that succeeded', async () => {
    const { importId } = await sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId, expectedBatchCount: 2 })
    const jobId = await stagedImport(sessions.snapshotImportSession(importId), 2)
    assert.equal(await chunksOf(jobId), 2)
    await svc.drainBulkJobs({ limit: 20 })
    assert.equal((await jobState(jobId))?.status, 'succeeded')
    assert.equal(await chunksOf(jobId), 0)
  })

  it('keeps the chunks of a requeued job, and deletes them when it fails for good', async () => {
    const { importId } = await sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId, expectedBatchCount: 1 })
    // A snapshot for a project that doesn't exist makes every attempt throw.
    const broken = { ...sessions.snapshotImportSession(importId), importId: createId(), projectId: createId() }
    const jobId = await stagedImport(broken, 1)
    await svc.drainBulkJobs({ limit: 20 })
    assert.deepEqual(await jobState(jobId), { status: 'queued', attempts: 1 })
    assert.equal(await chunksOf(jobId), 1)

    await pool!.query('UPDATE bulk_jobs SET attempts = 2 WHERE id = ?', [jobId])
    await svc.drainBulkJobs({ limit: 20 })
    assert.deepEqual(await jobState(jobId), { status: 'failed', attempts: 3 })
    assert.equal(await chunksOf(jobId), 0)
  })

  it('purges finished jobs older than 14 days with their chunks, and keeps newer and running ones', async () => {
    const insert = async (status: string, finishedDaysAgo: number | null) => {
      const id = createId()
      jobIds.push(id)
      // One transaction: a drain running elsewhere on this database (the lane's
      // server) may purge the job at any time, but never between the two inserts.
      const conn = await pool!.getConnection()
      await conn.beginTransaction()
      await conn.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, attempts, finished_at)
         VALUES (?, ?, ?, 'import_run', '{}', ?, 1, 1, ${finishedDaysAgo == null ? 'NULL' : 'NOW() - INTERVAL ? DAY'})`,
        finishedDaysAgo == null ? [id, projectId, SEED_ADMIN_ID, status] : [id, projectId, SEED_ADMIN_ID, status, finishedDaysAgo],
      )
      await conn.query(
        `INSERT INTO bulk_job_chunks (id, job_id, chunk_index, payload) VALUES (?, ?, 0, '{"rows":[]}')`,
        [createId(), id],
      )
      await conn.commit()
      conn.release()
      return id
    }
    const old = await insert('succeeded', 15)
    const oldFailed = await insert('failed', 15)
    const recent = await insert('succeeded', 13)
    const running = await insert('running', null)

    // Another drain may purge them first, so check what is left, not the count.
    await svc.purgeBulkJobs()
    assert.equal(await jobState(old), undefined)
    assert.equal(await jobState(oldFailed), undefined)
    assert.equal(await chunksOf(old), 0, 'chunks cascade with the job')
    assert.equal((await jobState(recent))?.status, 'succeeded')
    assert.equal((await jobState(running))?.status, 'running')
  })
})
