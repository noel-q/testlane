/**
 * WI-116 (copies, clones and imports stay hidden until their job finishes): the background CSV import (`import_run`
 * without `source: 'testiny'`) writes its folders and cases hidden, shows them all at once when it succeeds, and keeps
 * nothing (cases, folders, the custom fields it created) when it fails for good.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-hidden.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it, mock } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
let failNextBulkCaseInsert = false
let forcedBulkFailures = 0
/**
 * BUG-548: `afterReveal` throws on the first progress write after a reveal's marker (`'$.revealed'`) went out: the
 * import's done write, just after the reveal transaction committed. `progressWrites` throws on every progress write: a
 * retry fails before it reaches its reveal.
 */
let revealTrap: 'none' | 'afterReveal' | 'progressWrites' = 'none'
let sawReveal = false
let revealTrapFired = 0
let pool: mysql.Pool | undefined

if (!skip) {
  // Fails the next bulk case insert, so that chunk takes the per-row fallback (as import-batches.db.spec.ts does).
  pool = installTestDb({
    logQuery(query: string) {
      if (failNextBulkCaseInsert && query.startsWith('insert into `test_cases`')) {
        failNextBulkCaseInsert = false
        forcedBulkFailures += 1
        throw new Error('forced bulk write failure (test)')
      }
      if (revealTrap === 'none') return
      if (query.includes("'$.revealed'")) sawReveal = true
      const progressWrite = query.startsWith('update `bulk_jobs` set `progress_payload`')
      if (progressWrite && (revealTrap === 'progressWrites' || (revealTrap === 'afterReveal' && sawReveal))) {
        sawReveal = false
        revealTrapFired += 1
        throw new Error('forced failure after the reveal (test)')
      }
    },
  })
}

type Row = { title: string; folder?: string; steps?: string; customFieldValues?: Record<string, string> }

describe('WI-116: a background CSV import builds hidden', { skip }, () => {
  let jobs: typeof import('./BulkJobService')
  let sessions: typeof import('./ImportSessionService')
  let cases: typeof import('./TestCaseService')
  let createProject: typeof import('./ProjectService').createProject
  const jobIds: string[] = []

  async function one<T>(query: string, params: unknown[]): Promise<T> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }
  async function count(query: string, params: unknown[]): Promise<number> {
    return Number((await one<{ n: number }>(query, params)).n)
  }

  before(async () => {
    jobs = await import('./BulkJobService')
    sessions = await import('./ImportSessionService')
    cases = await import('./TestCaseService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  /** A new project and a CSV import job staged with `chunks`, not yet ready. */
  async function stage(tag: string, chunks: Row[][], newCustomFields?: Parameters<typeof sessions.createImportSession>[0]['newCustomFields']) {
    const slug = `spec-${tag}-${Date.now().toString(36)}`
    const projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    const { importId } = await sessions.createImportSession({
      actorId: SEED_ADMIN_ID,
      projectId,
      expectedBatchCount: chunks.length,
      ...(newCustomFields ? { newCustomFields } : {}),
    })
    const snapshot = sessions.snapshotImportSession(importId)
    const job = await jobs.enqueueBulkJob({
      projectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_run',
      ready: false,
      payload: { importId, totalRows: chunks.flat().length, estimatedBatches: chunks.length, sessionSnapshot: snapshot },
    })
    jobIds.push(job.id)
    for (const [chunkIndex, rows] of chunks.entries()) {
      await jobs.appendBulkJobChunk({ jobId: job.id, actorId: SEED_ADMIN_ID, projectId, chunkIndex, rows })
    }
    return { projectId, importId, jobId: job.id, createdFieldIds: snapshot.resolvedFields.createdFieldIds ?? [] }
  }

  const liveCases = (projectId: string) =>
    count('SELECT COUNT(*) n FROM test_cases WHERE project_id = ? AND is_archived = 0 AND recycled_at IS NULL', [projectId])
  const liveFolders = (projectId: string) => count('SELECT COUNT(*) n FROM folders WHERE project_id = ? AND recycled_at IS NULL', [projectId])

  it('stays hidden across a failed attempt, reuses its own hidden folders and rows on the retry, and shows everything at once', async () => {
    const chunks: Row[][] = [
      [
        { title: 'r1', folder: 'New A > New B' },
        { title: 'r2', folder: 'New A > New B' },
        { title: 'r3', folder: 'New A' },
        { title: 'bad', steps: '[1] a\n[1] b' },
      ],
      [
        { title: 'r4', folder: 'New A > New C' },
        { title: 'r5', folder: 'New A > New C' },
        { title: 'f1', folder: 'New D' },
      ],
      [
        // The same title and folder as chunk 1's r1: refused as already there, never a second copy.
        { title: 'r1', folder: 'New A > New B' },
        { title: 'r6', folder: 'New A > New B' },
        { title: 'r7', folder: 'New A > New C' },
      ],
    ]
    const { projectId, importId, jobId } = await stage('hidden', chunks)

    // The attempt that stopped: chunk 1 committed (hidden), then chunk 2 created its folder "New C" under the hidden
    // "New A" (createFolder commits on its own) and failed before its cases committed. No chunk result has "New C".
    const first = await sessions.applyImportBatch({ actorId: SEED_ADMIN_ID, projectId, importId, batchIndex: 0, rows: chunks[0], jobId, firstSourceRow: 1 })
    assert.equal(first.created, 3)
    assert.equal(await liveCases(projectId), 0, 'chunk 1 cases are hidden')
    assert.equal(await liveFolders(projectId), 0, 'chunk 1 folders are hidden')
    assert.equal(await count('SELECT COUNT(*) n FROM test_cases WHERE building_job_id = ?', [jobId]), 3)
    const newA = await one<{ id: string }>("SELECT id FROM folders WHERE project_id = ? AND name = 'New A'", [projectId])
    const strayC = await cases.createFolder({ actorId: SEED_ADMIN_ID, projectId, name: 'New C', parentId: newA.id, exceptJobId: jobId, buildingJobId: jobId })
    assert.equal(await liveFolders(projectId), 0, 'the failed chunk\'s folder is hidden too')

    await jobs.markBulkJobReady(jobId, SEED_ADMIN_ID, projectId)
    // As after a restart: the in-memory session has expired, so the job rebuilds it from the done chunks.
    const realNow = Date.now.bind(Date)
    mock.method(Date, 'now', () => realNow() + 31 * 60_000)
    failNextBulkCaseInsert = true
    forcedBulkFailures = 0
    const samples: Array<{ status: string; live: number }> = []
    try {
      let running = true
      const drain = jobs.drainBulkJobs({ limit: 20 }).finally(() => (running = false))
      while (running) {
        const status = (await one<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [jobId])).status
        samples.push({ status, live: await liveCases(projectId) })
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      await drain
    } finally {
      mock.restoreAll()
      failNextBulkCaseInsert = false
    }
    assert.equal(forcedBulkFailures, 1, 'chunk 2 took the per-row fallback')

    const job = await one<{ status: string; p: { created: number; hiddenUntilDone?: boolean; fallbackRowCount?: number; errors: Array<{ row: number; message: string }> } }>(
      'SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?',
      [jobId],
    )
    console.log(`hidden import: ${JSON.stringify({ status: job.status, created: job.p.created, fallback: job.p.fallbackRowCount, samples: samples.length, liveSeen: [...new Set(samples.map((x) => x.live))] })}`)
    assert.equal(job.status, 'succeeded')
    assert.equal(job.p.hiddenUntilDone, true)
    assert.equal(job.p.fallbackRowCount, 3)
    assert.ok(samples.every((x) => x.live === 0 || x.live === 8), 'never a part of the import shown: none, then all')
    assert.deepEqual(
      job.p.errors.map((e) => e.message).sort(),
      ['A test case named "r1" already exists in folder "New A > New B".', 'Steps: marker [1] appears twice'].sort(),
    )

    // Every case live once; nothing left hidden.
    assert.equal(await liveCases(projectId), 8)
    const titles = (await pool!.query('SELECT title, COUNT(*) n FROM test_cases WHERE project_id = ? GROUP BY title', [projectId]))[0] as Array<{ title: string; n: number }>
    assert.deepEqual(titles.map((t) => `${t.title}:${t.n}`).sort(), ['f1:1', 'r1:1', 'r2:1', 'r3:1', 'r4:1', 'r5:1', 'r6:1', 'r7:1'])
    assert.equal(await count('SELECT COUNT(*) n FROM test_cases WHERE building_job_id = ?', [jobId]), 0)
    assert.equal(await count('SELECT COUNT(*) n FROM folders WHERE building_job_id = ?', [jobId]), 0)

    // One folder per path, the failed chunk's "New C" reused, the fallback rows in the new "New D".
    const groups = (await pool!.query('SELECT parent_id, name, COUNT(*) n FROM folders WHERE project_id = ? GROUP BY parent_id, name', [projectId]))[0] as Array<{ name: string; n: number }>
    assert.deepEqual(groups.map((g) => `${g.name}:${g.n}`).sort(), ['New A:1', 'New B:1', 'New C:1', 'New D:1'])
    assert.equal(await liveFolders(projectId), 4)
    assert.equal(await count("SELECT COUNT(*) n FROM test_cases WHERE folder_id = ? AND title IN ('r4', 'r5', 'r7')", [strayC.id]), 3)
    const newD = await one<{ id: string }>("SELECT id FROM folders WHERE project_id = ? AND name = 'New D'", [projectId])
    assert.equal(await count("SELECT COUNT(*) n FROM test_cases WHERE folder_id = ? AND title = 'f1'", [newD.id]), 1)

    const report = await one<{ outcome: string; created_count: number }>('SELECT outcome, created_count FROM import_reports WHERE import_session_id = ?', [importId])
    assert.deepEqual(report, { outcome: 'partial', created_count: 8 })
  })

  it('a job that fails for good leaves no case, no folder and no new custom field, and reports 0 created with its errors', async () => {
    const fieldName = `Hidden site ${Date.now().toString(36)}`
    const huge = Array.from({ length: 10 }, (_, i) => ({ title: `huge ${i}`, steps: 'x'.repeat(60_000) }))
    const { projectId, importId, jobId, createdFieldIds } = await stage(
      'hidden-fail',
      [
        [
          { title: 'g1', folder: 'Gone A > Gone B', customFieldValues: { 'new:site': 'north' } },
          { title: 'g2', folder: 'Gone A', customFieldValues: { 'new:site': 'south' } },
          { title: 'g bad', steps: '[1] a\n[1] b' },
        ],
        huge,
      ],
      [{ mappingKey: 'new:site', name: fieldName, type: 'Text', required: false }],
    )
    assert.equal(createdFieldIds.length, 1, 'the import created a field')
    await jobs.markBulkJobReady(jobId, SEED_ADMIN_ID, projectId)
    await pool!.query('UPDATE bulk_jobs SET attempts = 2 WHERE id = ?', [jobId])
    await jobs.drainBulkJobs({ limit: 20 })

    const job = await one<{ status: string; p: { discarded?: boolean; created?: number; message?: string } }>(
      'SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?',
      [jobId],
    )
    assert.equal(job.status, 'failed')
    assert.deepEqual({ discarded: job.p.discarded, created: job.p.created, message: job.p.message }, { discarded: true, created: 0, message: 'Import failed; nothing was imported.' })
    assert.equal(await count('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [projectId]), 0)
    assert.equal(await count('SELECT COUNT(*) n FROM folders WHERE project_id = ?', [projectId]), 0)
    assert.equal(await count('SELECT COUNT(*) n FROM custom_field_definitions WHERE id = ?', [createdFieldIds[0]]), 0, 'the new field is gone')
    assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE project_id = ? AND action = 'case.build_discarded'", [projectId]), 1)
    const report = await one<{ id: string; outcome: string; created_count: number; folder_count: number; raw_error_count: number }>(
      'SELECT id, outcome, created_count, folder_count, raw_error_count FROM import_reports WHERE import_session_id = ?',
      [importId],
    )
    assert.deepEqual(
      { outcome: report.outcome, created_count: report.created_count, folder_count: report.folder_count, raw_error_count: report.raw_error_count },
      { outcome: 'failed', created_count: 0, folder_count: 0, raw_error_count: 1 },
    )
    const errors = (await pool!.query('SELECT `row_number`, message FROM import_report_errors WHERE report_id = ?', [report.id]))[0] as Array<{ row_number: number; message: string }>
    assert.deepEqual(errors.map((e) => `${e.row_number} ${e.message}`), ['3 Steps: marker [1] appears twice'], 'its row errors are in the report (Export errors)')
  })

  /** BUG-548: a 3-row import with a new custom field, staged and ready. */
  async function stageShown(tag: string) {
    const fieldName = `Shown site ${tag} ${Date.now().toString(36)}`
    const staged = await stage(
      tag,
      [
        [
          { title: 's1', customFieldValues: { 'new:site': 'east' } },
          { title: 's2', folder: 'Shown A' },
        ],
        [{ title: 's3', folder: 'Shown A > Shown B' }],
      ],
      [{ mappingKey: 'new:site', name: fieldName, type: 'Text', required: false }],
    )
    assert.equal(staged.createdFieldIds.length, 1, 'the import created a field')
    await jobs.markBulkJobReady(staged.jobId, SEED_ADMIN_ID, staged.projectId)
    return staged
  }

  /** Drains with the trap set, then clears it. */
  async function drainTrapped(trap: typeof revealTrap) {
    revealTrap = trap
    sawReveal = false
    try {
      await jobs.drainBulkJobs({ limit: 20 })
    } finally {
      revealTrap = 'none'
      sawReveal = false
    }
  }

  /** BUG-548: what a revealed import that failed for good ends with: succeeded, its cases, report, field and notice. */
  async function assertEndedSucceeded(staged: Awaited<ReturnType<typeof stageShown>>) {
    const { projectId, importId, jobId, createdFieldIds } = staged
    const job = await one<{ status: string; last_error: string | null; revealed: number | string | null; p: { phase?: string; created?: number; discarded?: boolean; message?: string } }>(
      "SELECT status, last_error, JSON_EXTRACT(payload, '$.revealed') AS revealed, progress_payload p FROM bulk_jobs WHERE id = ?",
      [jobId],
    )
    console.log(`BUG-548 ${staged.importId}: ${JSON.stringify(job)}`)
    assert.equal(job.status, 'succeeded')
    assert.equal(job.last_error, null)
    assert.equal(String(job.revealed), 'true', 'payload.revealed is set')
    assert.deepEqual(
      { phase: job.p.phase, created: job.p.created, discarded: job.p.discarded, message: job.p.message },
      { phase: 'done', created: 3, discarded: undefined, message: 'Import complete' },
    )
    assert.equal(await liveCases(projectId), 3, 'its cases are live')
    assert.equal(await count('SELECT COUNT(*) n FROM test_cases WHERE building_job_id = ?', [jobId]), 0)
    const report = await one<{ outcome: string; created_count: number; folder_count: number }>(
      'SELECT outcome, created_count, folder_count FROM import_reports WHERE import_session_id = ?',
      [importId],
    )
    assert.notEqual(report.outcome, 'failed')
    assert.equal(report.created_count, 3, 'the report counts the cases shown')
    assert.equal(report.folder_count, 2)
    assert.equal(await count('SELECT COUNT(*) n FROM custom_field_definitions WHERE id = ?', [createdFieldIds[0]]), 1, 'the field stays')
    assert.equal(
      await count('SELECT COUNT(*) n FROM custom_field_project_assignments WHERE field_id = ? AND project_id = ?', [createdFieldIds[0], projectId]),
      1,
      'and stays on the project',
    )
    const notice = await one<{ type: string }>(
      'SELECT type FROM notifications WHERE user_id = ? AND bulk_job_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
      [SEED_ADMIN_ID, jobId],
    )
    assert.equal(notice?.type, 'job_succeeded')
  }

  it('BUG-548: an import whose last attempt throws after its reveal ends succeeded, never "nothing was imported"', async () => {
    const staged = await stageShown('shown-drain')
    await pool!.query('UPDATE bulk_jobs SET attempts = 2 WHERE id = ?', [staged.jobId])
    revealTrapFired = 0
    await drainTrapped('afterReveal')
    assert.equal(revealTrapFired, 1, 'the done write after the reveal threw')
    await assertEndedSucceeded(staged)
  })

  it('BUG-548: an import the lease sweep fails after its reveal ends succeeded', async () => {
    const staged = await stageShown('shown-sweep')
    // Attempt 1 reveals, then throws on its done write: back in the queue, chunks kept, progress not yet done.
    revealTrapFired = 0
    await drainTrapped('afterReveal')
    assert.equal(revealTrapFired, 1)
    // The crash before the success write on the last attempt: still running, its lease long gone.
    await pool!.query(
      "UPDATE bulk_jobs SET status = 'running', attempts = 3, locked_by = 'dead-worker', locked_at = NOW() - INTERVAL 11 MINUTE, progress_payload = JSON_SET(progress_payload, '$.phase', 'importing') WHERE id = ?",
      [staged.jobId],
    )
    await pool!.query('DELETE FROM import_reports WHERE import_session_id = ?', [staged.importId])
    await jobs.drainBulkJobs({ limit: 20 })
    await assertEndedSucceeded(staged)
    assert.equal(await count('SELECT COUNT(*) n FROM bulk_job_chunks WHERE job_id = ?', [staged.jobId]), 0, 'its chunks went')
  })

  it("BUG-548: a revealed import whose retries fail before the reveal still ends succeeded (the marker survives a retry's writes)", async () => {
    const staged = await stageShown('shown-retry')
    revealTrapFired = 0
    await drainTrapped('afterReveal')
    assert.equal(revealTrapFired, 1, 'attempt 1 revealed, then threw')
    await drainTrapped('progressWrites')
    await drainTrapped('progressWrites')
    assert.equal(revealTrapFired, 3, 'attempts 2 and 3 threw before their reveal')
    const attempts = await one<{ attempts: number }>('SELECT attempts FROM bulk_jobs WHERE id = ?', [staged.jobId])
    assert.equal(attempts.attempts, 3)
    await assertEndedSucceeded(staged)
  })
})
