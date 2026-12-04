/**
 * BUG-304: staging a chunk on an import job, or marking it ready, under another project answers 404
 * JOB_NOT_FOUND (as another user's job does) and changes nothing.
 * Writes jobs, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-job-project.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('chunk and ready check the job\'s project (BUG-304)', { skip }, () => {
  let svc: typeof import('./BulkJobService')
  let projectA: string
  let projectB: string
  let jobId: string
  const jobIds: string[] = []

  async function one<T>(query: string, params: unknown[]): Promise<T> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }
  const chunksOf = async (id: string) =>
    Number((await one<{ n: number }>('SELECT COUNT(*) n FROM bulk_job_chunks WHERE job_id = ?', [id])).n)
  const readyOf = async (id: string) => Number((await one<{ ready: number }>('SELECT ready FROM bulk_jobs WHERE id = ?', [id])).ready)

  before(async () => {
    svc = await import('./BulkJobService')
    const sessions = await import('./ImportSessionService')
    const { createProject } = await import('./ProjectService')
    const tag = Date.now().toString(36)
    const make = async (name: string) =>
      (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-${name}-${tag}`, name: `spec-${name}-${tag}` })).id
    projectA = await make('job-project-a')
    projectB = await make('job-project-b')
    const { importId } = await sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId: projectA, expectedBatchCount: 1 })
    const job = await svc.enqueueBulkJob({
      projectId: projectA,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_run',
      ready: false,
      payload: { importId, totalRows: 1, estimatedBatches: 1, sessionSnapshot: sessions.snapshotImportSession(importId) },
    })
    jobId = job.id
    jobIds.push(job.id)
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  it('refuses a chunk under another project and stages it under the job\'s own', async () => {
    const rows = [{ title: `BUG-304 spec ${jobId}` }]
    await assert.rejects(
      svc.appendBulkJobChunk({ jobId, actorId: SEED_ADMIN_ID, projectId: projectB, chunkIndex: 0, rows }),
      { code: 'JOB_NOT_FOUND', message: 'Job not found.' },
    )
    assert.equal(await chunksOf(jobId), 0)
    await svc.appendBulkJobChunk({ jobId, actorId: SEED_ADMIN_ID, projectId: projectA, chunkIndex: 0, rows })
    assert.equal(await chunksOf(jobId), 1)
  })

  it('refuses ready under another project and marks it ready under the job\'s own', async () => {
    await assert.rejects(svc.markBulkJobReady(jobId, SEED_ADMIN_ID, projectB), { code: 'JOB_NOT_FOUND', message: 'Job not found.' })
    assert.equal(await readyOf(jobId), 0)
    const view = await svc.markBulkJobReady(jobId, SEED_ADMIN_ID, projectA)
    assert.equal(view.ready, true)
    assert.equal(await readyOf(jobId), 1)
  })
})
