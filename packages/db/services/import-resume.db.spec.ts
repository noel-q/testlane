/**
 * Queued import resume and report (WI-41, WI-07): a committed chunk is never
 * re-run or lost, totals come from chunk results, a final failure is reported.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-resume.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it, mock } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('queued import resume and report', { skip }, () => {
  let jobs: typeof import('./BulkJobService')
  let sessions: typeof import('./ImportSessionService')
  let createProject: typeof import('./ProjectService').createProject
  const jobIds: string[] = []

  async function one<T>(query: string, params: unknown[]): Promise<T> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }

  before(async () => {
    jobs = await import('./BulkJobService')
    sessions = await import('./ImportSessionService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  /** A new project and an import job staged with `chunks`, not yet ready (no drain picks it up). */
  async function stage(tag: string, chunks: Array<Array<{ title: string; steps?: string }>>) {
    const slug = `spec-${tag}-${Date.now().toString(36)}`
    const projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    const { importId } = await sessions.createImportSession({
      actorId: SEED_ADMIN_ID,
      projectId,
      expectedBatchCount: chunks.length,
    })
    const job = await jobs.enqueueBulkJob({
      projectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_run',
      ready: false,
      payload: {
        importId,
        totalRows: chunks.flat().length,
        estimatedBatches: chunks.length,
        sessionSnapshot: sessions.snapshotImportSession(importId),
      },
    })
    jobIds.push(job.id)
    for (const [chunkIndex, rows] of chunks.entries()) {
      await jobs.appendBulkJobChunk({ jobId: job.id, actorId: SEED_ADMIN_ID, projectId, chunkIndex, rows })
    }
    return { projectId, importId, jobId: job.id }
  }

  const rowsOf = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ title: `${prefix} ${i + 1}` }))
  const badSteps = { steps: '[1] a\n[1] b' }

  it('skips a chunk that committed before a restart, keeps its cases for rollback, and reports every chunk', async () => {
    const chunks = [
      [...rowsOf('c0', 3), { title: 'c0 bad', ...badSteps }],
      rowsOf('c1', 3),
      [...rowsOf('c2', 2), { title: 'c2 bad', ...badSteps }],
    ]
    const { projectId, importId, jobId } = await stage('resume', chunks)

    // The attempt that "died": chunk 0 committed (with its result), progress never written.
    const committed = await sessions.applyImportBatch({
      actorId: SEED_ADMIN_ID,
      projectId,
      importId,
      batchIndex: 0,
      rows: chunks[0],
      jobId,
      firstSourceRow: 1,
    })
    const chunk0 = await one<{ status: string }>('SELECT status FROM bulk_job_chunks WHERE job_id = ? AND chunk_index = 0', [jobId])
    assert.equal(chunk0.status, 'done')
    assert.equal((await one<{ p: unknown }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [jobId])).p, null)

    await jobs.markBulkJobReady(jobId, SEED_ADMIN_ID, projectId)
    // As after a restart: the in-memory session has expired, so the job rebuilds it (ensureImportSession) from the
    // done chunks. Date.now past the session TTL makes pruneSessions drop the one chunk 0 left behind.
    const realNow = Date.now.bind(Date)
    mock.method(Date, 'now', () => realNow() + 31 * 60_000)
    try {
      await jobs.drainBulkJobs({ limit: 20 })
    } finally {
      mock.restoreAll()
    }

    const job = await one<{ status: string; progress_payload: { createdCaseIds?: string[]; errors: Array<{ row: number; message: string }>; created: number } }>(
      'SELECT status, progress_payload FROM bulk_jobs WHERE id = ?',
      [jobId],
    )
    assert.equal(job.status, 'succeeded')
    // BUG-346: the ids live in import_created_cases, not the progress.
    assert.ok(!('createdCaseIds' in job.progress_payload), 'no created ids in the progress')
    const tableIds = await jobs.listImportCreatedCaseIds(jobId)
    const cases = await one<{ n: number }>('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [projectId])
    assert.equal(Number(cases.n), 8, 'chunk 0 was not re-run')
    assert.ok(!job.progress_payload.errors.some((e) => /already exists/.test(e.message)))
    for (const id of committed.createdCaseIds ?? []) {
      assert.ok(tableIds.includes(id), 'chunk 0 case in the table')
      assert.ok(sessions.getImportRollbackTargets(importId, projectId, SEED_ADMIN_ID)?.createdCaseIds.includes(id), 'chunk 0 case in session rollback targets')
    }
    assert.equal(tableIds.length, 8)
    assert.equal(job.progress_payload.created, 8)
    // The session rebuild (ensureImportSession) has every id: the 3 of chunk 0 from the table's source, the rest from this run.
    const sessionIds = sessions.getImportRollbackTargets(importId, projectId, SEED_ADMIN_ID)?.createdCaseIds ?? []
    assert.deepEqual([...sessionIds].sort(), [...tableIds].sort())
    assert.deepEqual(
      job.progress_payload.errors.map((e) => e.row),
      [4, 10],
      'source rows numbered across the skipped chunk',
    )

    const report = await one<{ outcome: string; created_count: number; raw_error_count: number; error_row_count: number; warning_count: number; updated_count: number }>(
      'SELECT outcome, created_count, raw_error_count, error_row_count, warning_count, updated_count FROM import_reports WHERE import_session_id = ?',
      [importId],
    )
    // BUG-349: a CSV import has no warnings and updates nothing.
    assert.deepEqual(report, { outcome: 'partial', created_count: 8, raw_error_count: 2, error_row_count: 2, warning_count: 0, updated_count: 0 })
  })

  it('WI-116: a job that fails for good keeps no case, says so in its progress and reports 0 created with its errors', async () => {
    // Chunk 1 is over the 512 KB batch limit, so every attempt throws on it.
    const huge = Array.from({ length: 10 }, (_, i) => ({ title: `huge ${i}`, steps: 'x'.repeat(60_000) }))
    const { projectId, importId, jobId } = await stage('fail', [[...rowsOf('ok', 4), { title: 'ok bad', ...badSteps }], huge])
    await jobs.markBulkJobReady(jobId, SEED_ADMIN_ID, projectId)
    await pool!.query('UPDATE bulk_jobs SET attempts = 2 WHERE id = ?', [jobId])
    await jobs.drainBulkJobs({ limit: 20 })

    const job = await one<{ status: string; p: { discarded?: boolean; created?: number; message?: string; errors?: unknown[] } }>(
      'SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?',
      [jobId],
    )
    assert.equal(job.status, 'failed')
    assert.equal(job.p.discarded, true)
    assert.equal(job.p.created, 0)
    assert.equal(job.p.message, 'Import failed; nothing was imported.')
    assert.equal(job.p.errors?.length, 1, 'the row errors are kept')
    const report = await one<{ outcome: string; created_count: number; folder_count: number; raw_error_count: number }>(
      'SELECT outcome, created_count, folder_count, raw_error_count FROM import_reports WHERE import_session_id = ?',
      [importId],
    )
    assert.deepEqual(report, { outcome: 'failed', created_count: 0, folder_count: 0, raw_error_count: 1 })
    const chunks = await one<{ n: number }>('SELECT COUNT(*) n FROM bulk_job_chunks WHERE job_id = ?', [jobId])
    assert.equal(Number(chunks.n), 0, 'chunks deleted after the report was written')
    assert.equal(Number((await one<{ n: number }>('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [projectId])).n), 0)
    assert.equal(Number((await one<{ n: number }>('SELECT COUNT(*) n FROM folders WHERE project_id = ?', [projectId])).n), 0)
  })
  /** Rolls the job's created cases back as the route does (table + old progress), returns the project's live cases. */
  async function rollBack(projectId: string, importId: string, jobId: string): Promise<{ ids: number; live: number }> {
    const progress = (await one<{ p: unknown }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [jobId]))?.p ?? null
    const createdCaseIds = await jobs.importJobCreatedCaseIds(jobId, progress, projectId)
    const rollback = await jobs.enqueueBulkJob({
      projectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_rollback',
      payload: { importId, scope: 'cases_and_folders', createdCaseIds, createdFolderIds: [], createdFieldIds: [] },
    })
    jobIds.push(rollback.id)
    await jobs.drainBulkJobs({ limit: 20 })
    const done = await one<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [rollback.id])
    assert.equal(done.status, 'succeeded')
    const live = await one<{ n: number }>('SELECT COUNT(*) n FROM test_cases WHERE project_id = ? AND recycled_at IS NULL', [projectId])
    return { ids: createdCaseIds.length, live: Number(live.n) }
  }

  it('BUG-346: a 2,000-row, 10-chunk import keeps no ids in its progress; the table has them all and rolls back', async () => {
    const chunks = Array.from({ length: 10 }, (_, c) => rowsOf(`big${c}`, 200))
    const { projectId, importId, jobId } = await stage('ids-table', chunks)
    await jobs.markBulkJobReady(jobId, SEED_ADMIN_ID, projectId)

    // Sample the row while the drain runs: the progress never holds created ids, the table is never behind it.
    const samples: Array<{ hasIds: boolean; created: number; rows: number; bytes: number }> = []
    let running = true
    const drain = jobs.drainBulkJobs({ limit: 20 }).finally(() => (running = false))
    while (running) {
      const row = await one<{ p: { created?: number; createdCaseIds?: unknown } | null; n: number; bytes: number | null }>(
        'SELECT progress_payload p, LENGTH(progress_payload) bytes, (SELECT COUNT(*) FROM import_created_cases WHERE job_id = ?) n FROM bulk_jobs WHERE id = ?',
        [jobId, jobId],
      )
      if (row.p) samples.push({ hasIds: 'createdCaseIds' in row.p, created: row.p.created ?? 0, rows: Number(row.n), bytes: Number(row.bytes) })
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await drain

    const job = await one<{ status: string; p: { created: number; createdCaseIds?: unknown }; bytes: number }>(
      'SELECT status, progress_payload p, LENGTH(progress_payload) bytes FROM bulk_jobs WHERE id = ?',
      [jobId],
    )
    const tableRows = Number((await one<{ n: number }>('SELECT COUNT(*) n FROM import_created_cases WHERE job_id = ?', [jobId])).n)
    const distinct = Array.from(new Set(samples.map((x) => x.created)))
    console.log(`csv 2000: ${JSON.stringify({ status: job.status, created: job.p.created, tableRows, finalBytes: job.bytes, samples: samples.length, createdSeen: distinct, maxBytes: Math.max(...samples.map((x) => x.bytes)) })}`)
    assert.equal(job.status, 'succeeded')
    assert.ok(samples.length > 0, 'the progress was sampled while the job ran')
    assert.ok(samples.every((x) => !x.hasIds), 'no sample holds createdCaseIds')
    assert.ok(samples.every((x) => x.rows >= x.created), 'the table is never behind the progress')
    assert.ok(!('createdCaseIds' in job.p))
    assert.equal(job.p.created, 2000)
    assert.equal(tableRows, 2000)
    // BUG-349: a clean CSV import reads 0, 0, 0.
    const report = await one<{ outcome: string; error_row_count: number; warning_count: number; updated_count: number }>(
      'SELECT outcome, error_row_count, warning_count, updated_count FROM import_reports WHERE import_session_id = ?',
      [importId],
    )
    assert.deepEqual(report, { outcome: 'success', error_row_count: 0, warning_count: 0, updated_count: 0 })

    const result = await rollBack(projectId, importId, jobId)
    console.log(`csv 2000 rollback: ${JSON.stringify(result)}`)
    assert.deepEqual(result, { ids: 2000, live: 0 })

    // The purge deletes the job row; its table rows go with it (FK cascade).
    await pool!.query("UPDATE bulk_jobs SET finished_at = NOW() - INTERVAL 15 DAY WHERE id = ?", [jobId])
    await jobs.purgeBulkJobs()
    assert.equal((await one<{ n: number }>('SELECT COUNT(*) n FROM bulk_jobs WHERE id = ?', [jobId])).n, 0)
    assert.equal(Number((await one<{ n: number }>('SELECT COUNT(*) n FROM import_created_cases WHERE job_id = ?', [jobId])).n), 0)
  })

  it('WI-116: an import the lease sweep fails for good gets a failed report and keeps no case or folder', async () => {
    const chunks = [[...rowsOf('swept0', 5).map((row) => ({ ...row, folder: 'Swept A > Swept B' })), { title: 'swept bad', ...badSteps }], rowsOf('swept1', 5)]
    const { projectId, importId, jobId } = await stage('swept', chunks)
    // Chunk 0 committed, then the process died holding the job: running, out of attempts, lease long gone.
    await sessions.applyImportBatch({ actorId: SEED_ADMIN_ID, projectId, importId, batchIndex: 0, rows: chunks[0], jobId, firstSourceRow: 1 })
    assert.equal(Number((await one<{ n: number }>('SELECT COUNT(*) n FROM test_cases WHERE building_job_id = ?', [jobId])).n), 5, 'chunk 0 built hidden')
    await jobs.markBulkJobReady(jobId, SEED_ADMIN_ID, projectId)
    await pool!.query(
      "UPDATE bulk_jobs SET status = 'running', attempts = 3, locked_by = 'dead-worker', locked_at = NOW() - INTERVAL 11 MINUTE WHERE id = ?",
      [jobId],
    )
    const drained = await jobs.drainBulkJobs({ limit: 20 })
    const job = await one<{ status: string; last_error: string; p: { discarded?: boolean; created?: number } | null }>(
      'SELECT status, last_error, progress_payload p FROM bulk_jobs WHERE id = ?',
      [jobId],
    )
    const chunksLeft = Number((await one<{ n: number }>('SELECT COUNT(*) n FROM bulk_job_chunks WHERE job_id = ?', [jobId])).n)
    console.log(`swept: ${JSON.stringify({ status: job.status, last_error: job.last_error, reclaimed: drained.reclaimed, chunksLeft })}`)
    assert.equal(job.status, 'failed')
    assert.equal(job.last_error, 'Lease expired while running')
    assert.equal(job.p?.discarded, true)
    assert.equal(job.p?.created, 0)
    assert.equal(chunksLeft, 0, 'the sweep deleted the chunks')
    const report = await one<{ outcome: string; created_count: number; folder_count: number; raw_error_count: number }>(
      'SELECT outcome, created_count, folder_count, raw_error_count FROM import_reports WHERE import_session_id = ?',
      [importId],
    )
    assert.deepEqual(report, { outcome: 'failed', created_count: 0, folder_count: 0, raw_error_count: 1 })
    assert.equal(Number((await one<{ n: number }>('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [projectId])).n), 0)
    assert.equal(Number((await one<{ n: number }>('SELECT COUNT(*) n FROM folders WHERE project_id = ?', [projectId])).n), 0)
  })

  it('BUG-346: a job written the old way (ids in its progress, no table rows) still rolls back every case', async () => {
    const chunks = [rowsOf('old0', 4), rowsOf('old1', 4)]
    const { projectId, importId, jobId } = await stage('old-row', chunks)
    await jobs.markBulkJobReady(jobId, SEED_ADMIN_ID, projectId)
    await jobs.drainBulkJobs({ limit: 20 })
    const ids = await jobs.listImportCreatedCaseIds(jobId)
    assert.equal(ids.length, 8)
    // As before the fix: the ids in the progress, none in the table.
    await pool!.query('DELETE FROM import_created_cases WHERE job_id = ?', [jobId])
    await pool!.query("UPDATE bulk_jobs SET progress_payload = JSON_SET(progress_payload, '$.createdCaseIds', CAST(? AS JSON)) WHERE id = ?", [
      JSON.stringify(ids),
      jobId,
    ])
    assert.equal((await jobs.listImportCreatedCaseIds(jobId)).length, 0)
    const result = await rollBack(projectId, importId, jobId)
    assert.deepEqual(result, { ids: 8, live: 0 })
  })
})
