/**
 * BUG-204: both 30-minute import limits count from the last use, not from the start.
 * An import session stays alive while batches keep arriving; a staging job (`ready = 0`)
 * is failed only once 30 minutes pass without a chunk.
 * Writes jobs, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-timeouts.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()
const MINUTE = 60 * 1000

describe('import timeouts count from the last use', { skip }, () => {
  let svc: typeof import('./BulkJobService')
  let sessions: typeof import('./ImportSessionService')
  let createProject: typeof import('./ProjectService').createProject
  let projectId: string
  const jobIds: string[] = []

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-ttl-${tag}-${Date.now().toString(36)}`
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  before(async () => {
    svc = await import('./BulkJobService')
    sessions = await import('./ImportSessionService')
    createProject = (await import('./ProjectService')).createProject
    projectId = await newProject('session')
  })

  afterEach(() => {
    sessions.setImportSessionClockForTests(0)
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  const batch = (importId: string, batchIndex: number) =>
    sessions.applyImportBatch({
      actorId: SEED_ADMIN_ID,
      projectId,
      importId,
      batchIndex,
      rows: [{ title: `TTL spec ${importId} ${batchIndex}` }],
    })

  it('keeps a session that was used 20 minutes ago, 40 minutes after it started', async () => {
    const { importId } = await sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId, expectedBatchCount: 2 })
    sessions.setImportSessionClockForTests(20 * MINUTE)
    assert.equal((await batch(importId, 0)).created, 1)
    sessions.setImportSessionClockForTests(40 * MINUTE)
    assert.equal((await batch(importId, 1)).created, 1)
  })

  it('expires a session left idle for 31 minutes', async () => {
    const { importId } = await sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId, expectedBatchCount: 1 })
    sessions.setImportSessionClockForTests(31 * MINUTE)
    await assert.rejects(batch(importId, 0), { code: 'IMPORT_SESSION_NOT_FOUND' })
  })

  // One active import per project (job-guard), so each staging job gets its own project.
  async function stagingJob(createdMinutesAgo: number, chunkMinutesAgo: number[]): Promise<string> {
    const stagingProjectId = await newProject('staging')
    const { importId } = await sessions.createImportSession({
      actorId: SEED_ADMIN_ID,
      projectId: stagingProjectId,
      expectedBatchCount: 1,
    })
    const job = await svc.enqueueBulkJob({
      projectId: stagingProjectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_run',
      ready: false,
      payload: {
        importId,
        totalRows: chunkMinutesAgo.length,
        estimatedBatches: chunkMinutesAgo.length,
        sessionSnapshot: sessions.snapshotImportSession(importId),
      },
    })
    jobIds.push(job.id)
    for (let chunkIndex = 0; chunkIndex < chunkMinutesAgo.length; chunkIndex++) {
      await svc.appendBulkJobChunk({
        jobId: job.id,
        actorId: SEED_ADMIN_ID,
        projectId: stagingProjectId,
        chunkIndex,
        rows: [{ title: `TTL staging ${job.id} ${chunkIndex}` }],
      })
      await pool!.query(
        'UPDATE bulk_job_chunks SET created_at = NOW() - INTERVAL ? MINUTE WHERE job_id = ? AND chunk_index = ?',
        [chunkMinutesAgo[chunkIndex], job.id, chunkIndex],
      )
    }
    await pool!.query('UPDATE bulk_jobs SET created_at = NOW() - INTERVAL ? MINUTE WHERE id = ?', [
      createdMinutesAgo,
      job.id,
    ])
    return job.id
  }

  async function jobState(jobId: string): Promise<{ status: string; lastError: string | null; chunks: number }> {
    const [rows] = await pool!.query(
      `SELECT j.status, j.last_error AS lastError,
              (SELECT COUNT(*) FROM bulk_job_chunks ch WHERE ch.job_id = j.id) AS chunks
         FROM bulk_jobs j WHERE j.id = ?`,
      [jobId],
    )
    const row = (rows as Array<{ status: string; lastError: string | null; chunks: number }>)[0]
    return { status: row.status, lastError: row.lastError, chunks: Number(row.chunks) }
  }

  it('fails a staging job only once its newest chunk is over 30 minutes old', async () => {
    const recentChunk = await stagingJob(40, [38, 5])
    const staleChunk = await stagingJob(40, [38, 31])
    const noChunk = await stagingJob(31, [])

    await svc.drainBulkJobs({ limit: 20 })

    assert.deepEqual(await jobState(recentChunk), { status: 'queued', lastError: null, chunks: 2 })
    const staging = 'Import staging timed out before chunks were marked ready'
    assert.deepEqual(await jobState(staleChunk), { status: 'failed', lastError: staging, chunks: 0 })
    assert.deepEqual(await jobState(noChunk), { status: 'failed', lastError: staging, chunks: 0 })
  })
})
