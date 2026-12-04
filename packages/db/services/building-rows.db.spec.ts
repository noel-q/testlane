/**
 * WI-116 (tasks 01-02): folders and cases a background job is still building (`building_job_id`) are in no list, count,
 * Recycle Bin, restore or purge, and answer 404 by id; `revealBuiltBy` shows them without touching `updated_at`;
 * `discardBuiltBy` deletes them with their attachment rows and objects. A copy job's chunks build hidden: a copy
 * that stops after its first chunk shows nothing and leaves only what discardBuiltBy removes; one that completes
 * shows every copy at once with one summary row, and a retry after that writes no second one. Builds its own project with a fake job id and
 * removes it. Writes data and an object in the lane bucket, so it runs only on a disposable database
 * (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/building-rows.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
/** BUG-562: while set, the reveal's marker write throws, so the reveal transaction rolls back (a copy fails before it). */
let failRevealStamp = false
/** BUG-565: while set, every delete of test cases throws, so a discard of a job with building cases fails. */
let failCaseDeletes = false
const pool: mysql.Pool | undefined = skip
  ? undefined
  : installTestDb({
      logQuery(query: string) {
        if (failRevealStamp && query.includes("'$.revealed'")) throw new Error('forced failure at the reveal (test)')
        if (failCaseDeletes && query.startsWith('delete from `test_cases`')) throw new Error('forced case delete failure (test)')
      },
    })

describe('rows a job is still building (WI-116)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let building: typeof import('../src/bulk-jobs/building')
  let s3: typeof import('../src/storage/s3-client')
  let createId: () => string
  const stamp = Date.now().toString(36)
  const A = SEED_ADMIN_ID
  let projectId = ''
  let liveFolderId = ''
  let recycledCaseId = ''
  const jobA = { id: '', folderId: '', childFolderId: '', caseIds: [] as string[] }
  const jobB = { id: '', folderId: '', childFolderId: '', caseIds: [] as string[], attachmentKey: '' }
  const objectKeys: string[] = []

  const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
    ((await pool!.query(sql, args)) as unknown as [T[]])[0]
  const code = (expected: string) => (err: unknown) => {
    assert.equal((err as { code?: string }).code, expected, (err as Error).message)
    return true
  }
  async function objectExists(key: string): Promise<boolean> {
    try {
      await s3.headObject(key)
      return true
    } catch {
      return false
    }
  }

  /** A building folder with a building child, and two building cases (one in the child, one in the live folder). */
  async function buildFor(job: { id: string; folderId: string; childFolderId: string; caseIds: string[] }, tag: string) {
    const { db } = await import('../src/index')
    const { folders, testCases, testCaseSteps } = await import('../schema')
    job.id = createId()
    job.folderId = createId()
    job.childFolderId = createId()
    await db.insert(folders).values({ id: job.folderId, projectId, name: `Copy ${tag}`, ...building.buildingFolderValues(job.id) })
    await db
      .insert(folders)
      .values({ id: job.childFolderId, projectId, parentId: job.folderId, name: `Child ${tag}`, ...building.buildingFolderValues(job.id) })
    const old = new Date('2026-01-02T03:04:05Z')
    for (const [i, folderId] of [job.childFolderId, liveFolderId].entries()) {
      const id = createId()
      await db.insert(testCases).values({
        id,
        caseRef: `B${tag}-${i + 1}`,
        projectId,
        folderId,
        title: `Building ${tag} ${i + 1}`,
        createdBy: A,
        createdAt: old,
        updatedAt: old,
        ...building.buildingCaseValues(job.id),
      })
      await db.insert(testCaseSteps).values({ id: createId(), testCaseId: id, position: 1, action: 'Do', expectedResult: 'Done' })
      job.caseIds.push(id)
    }
  }

  before(async () => {
    cases = await import('./TestCaseService')
    building = await import('../src/bulk-jobs/building')
    s3 = await import('../src/storage/s3-client')
    ;({ createId } = await import('../src/utils/id'))
    const { createProject } = await import('./ProjectService')
    const slug = `spec-building-${stamp}`
    projectId = (await createProject({ actorId: A, orgId: SEED_ORG_ID, slug, name: slug })).id
    liveFolderId = (await cases.createFolder({ actorId: A, projectId, name: 'Live folder' })).id
    await cases.createCase({ actorId: A, projectId, title: 'Live case', folderId: liveFolderId })
    recycledCaseId = (await cases.createCase({ actorId: A, projectId, title: 'Recycled by a person' })).id
    await cases.recycleCase({ actorId: A, projectId, caseId: recycledCaseId })
    await buildFor(jobA, 'A')
    await buildFor(jobB, 'B')
    // One attachment, with its object in the lane bucket, on a case of job B.
    const { attachmentObjectKey } = await import('../src/storage/attachment-keys')
    const attachmentId = createId()
    jobB.attachmentKey = attachmentObjectKey(SEED_ORG_ID, projectId, attachmentId)
    objectKeys.push(jobB.attachmentKey)
    const bytes = new TextEncoder().encode('building attachment')
    await s3.putObject(jobB.attachmentKey, bytes, 'text/plain')
    await pool!.query(
      `INSERT INTO attachments_metadata (id, org_id, project_id, entity_type, entity_id, filename, content_type, size_bytes, s3_bucket, s3_key, uploaded_by)
       VALUES (?, ?, ?, 'test_case', ?, 'note.txt', 'text/plain', ?, ?, ?, ?)`,
      [attachmentId, SEED_ORG_ID, projectId, jobB.caseIds[0], bytes.byteLength, process.env.S3_ATTACHMENTS_BUCKET, jobB.attachmentKey, A],
    )
  })

  after(async () => {
    for (const key of objectKeys) await s3.deleteObject(key).catch(() => {})
    if (!projectId) {
      await pool?.end()
      return
    }
    await pool!.query('DELETE FROM attachments_metadata WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [projectId])
    await pool!.query('UPDATE folders SET parent_id = NULL WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM folders WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    await pool?.end()
  })

  it('leaves building rows out of every list, count and bin, and lists the recycled case', async () => {
    const all = [...jobA.caseIds, ...jobB.caseIds]
    const listed = await cases.listCases({ actorId: A, projectId, includeArchived: true, limit: 500 })
    assert.deepEqual(listed.cases.map((c) => c.title), ['Live case'])
    assert.equal(listed.total, 1)
    const archived = await cases.listCases({ actorId: A, projectId, folderId: '__archived__', limit: 500 })
    assert.equal(archived.cases.length, 0)

    const tree = await cases.listFolders(A, projectId)
    assert.deepEqual(tree.folders.map((f) => f.name), ['Live folder'])
    assert.equal(tree.folders[0]!.caseCount, 1)
    assert.equal(tree.totalCount, 1)

    assert.equal(await cases.countRecycledCases(projectId), 1)
    assert.deepEqual(await cases.listRecycledCaseIds(projectId), [recycledCaseId])
    const page = await cases.listCasesInRecycleBinPage(projectId, { offset: 0, limit: 50 })
    assert.equal(page.total, 1)
    assert.deepEqual(page.rows.map((r) => r.entityId), [recycledCaseId])
    assert.deepEqual((await cases.listCasesInRecycleBin(projectId)).map((r) => r.entityId), [recycledCaseId])
    assert.equal((await cases.listFoldersInRecycleBin(projectId)).length, 0)
    for (const id of all) assert.ok(!page.rows.some((r) => r.entityId === id))
  })

  it('refuses restore, purge and reads by id of a building row', async () => {
    const caseId = jobA.caseIds[0]!
    await assert.rejects(() => cases.restoreCase({ actorId: A, projectId, caseId }), code('NOT_RECYCLED'))
    await assert.rejects(() => cases.purgeCaseNow(A, projectId, caseId), code('NOT_IN_RECYCLE_BIN'))
    await assert.rejects(() => cases.restoreFolder({ actorId: A, projectId, folderId: jobA.folderId }), code('NOT_RECYCLED'))
    await assert.rejects(() => cases.purgeFolderNow(A, projectId, jobA.folderId), code('NOT_IN_RECYCLE_BIN'))
    await assert.rejects(() => cases.getCase(A, projectId, caseId), code('CASE_NOT_FOUND'))
    await assert.rejects(() => cases.updateCase({ actorId: A, projectId, caseId, patch: { title: 'x' } }), code('CASE_NOT_FOUND'))
    const bulk = await cases.resolveBulkCandidates({ projectId, action: 'restore_recycled', caseIds: [caseId, recycledCaseId] })
    assert.deepEqual(bulk.targetIds, [recycledCaseId])
    const [row] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE building_job_id = ?', [jobA.id])
    assert.equal(Number(row!.n), 2)
  })

  it('revealBuiltBy shows a job\'s rows at once and keeps updated_at', async () => {
    const { db } = await import('../src/index')
    const counts = await db.transaction((tx) => building.revealBuiltBy(jobA.id, tx))
    assert.deepEqual(counts, { folders: 2, cases: 2 })
    const rows = await q<{ updated_at: Date; is_archived: number; recycled_at: Date | null; building_job_id: string | null }>(
      'SELECT updated_at, is_archived, recycled_at, building_job_id FROM test_cases WHERE id IN (?)',
      [jobA.caseIds],
    )
    for (const r of rows) {
      assert.equal(new Date(r.updated_at).toISOString(), '2026-01-02T03:04:05.000Z')
      assert.equal(Number(r.is_archived), 0)
      assert.equal(r.recycled_at, null)
      assert.equal(r.building_job_id, null)
    }
    const listed = await cases.listCases({ actorId: A, projectId, limit: 500 })
    assert.equal(listed.total, 3)
    const tree = await cases.listFolders(A, projectId)
    assert.deepEqual(tree.folders.map((f) => f.name).sort(), ['Child A', 'Copy A', 'Live folder'])
    assert.equal((await cases.getCase(A, projectId, jobA.caseIds[0]!)).title, 'Building A 1')
    // A second reveal is a no-op; the user-recycled case stays in the bin.
    assert.deepEqual(await db.transaction((tx) => building.revealBuiltBy(jobA.id, tx)), { folders: 0, cases: 0 })
    assert.equal(await cases.countRecycledCases(projectId), 1)
  })

  it('discardBuiltBy leaves no row, step, attachment row or object of the job', async () => {
    assert.equal(await objectExists(jobB.attachmentKey), true)
    const out = await building.discardBuiltBy([jobB.id])
    assert.deepEqual(
      out.map(({ projectId: p, cases: c, folders: f, attachments: a }) => ({ p, c, f, a })),
      [{ p: projectId, c: 2, f: 2, a: 1 }],
    )
    const [c] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE building_job_id = ? OR id IN (?)', [jobB.id, jobB.caseIds])
    const [f] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM folders WHERE building_job_id = ?', [jobB.id])
    const [s] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_case_steps WHERE test_case_id IN (?)', [jobB.caseIds])
    const [a] = await q<{ n: number }>("SELECT COUNT(*) AS n FROM attachments_metadata WHERE entity_type = 'test_case' AND entity_id IN (?)", [jobB.caseIds])
    assert.deepEqual([Number(c!.n), Number(f!.n), Number(s!.n), Number(a!.n)], [0, 0, 0, 0])
    assert.equal(await objectExists(jobB.attachmentKey), false)
    const audit = await q<{ metadata: unknown }>(
      "SELECT metadata FROM audit_log WHERE project_id = ? AND action = 'case.build_discarded'",
      [projectId],
    )
    assert.equal(audit.length, 1)
    // Discarding again (or a job that built nothing) does nothing and never throws.
    assert.deepEqual(await building.discardBuiltBy([jobB.id, createId()]), [])
    // What a person sees is unchanged: the live case, job A's revealed cases and the recycled one.
    assert.equal((await cases.listCases({ actorId: A, projectId, limit: 500 })).total, 3)
    assert.equal(await cases.countRecycledCases(projectId), 1)
  })

  describe('a copy job builds hidden (task-02)', () => {
    const sourceIds: string[] = []
    const audits = async (action: string) =>
      Number((await q<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE project_id = ? AND action = ?', [projectId, action]))[0]!.n)
    const live = async () => (await cases.listCases({ actorId: A, projectId, limit: 1 })).total

    before(async () => {
      const { db } = await import('../src/index')
      const { testCases } = await import('../schema')
      const rows = Array.from({ length: 1001 }, (_, i) => ({
        id: createId(),
        caseRef: `S-${i + 1}`,
        projectId,
        folderId: liveFolderId,
        title: `Source ${i + 1}`,
        createdBy: A,
        position: 1000 + i,
      }))
      for (let i = 0; i < rows.length; i += 500) await db.insert(testCases).values(rows.slice(i, i + 500))
      sourceIds.push(...rows.map((row) => row.id))
    })

    it('a copy that fails after its first chunk shows nothing, and the discard removes what it wrote', async () => {
      const jobId = createId()
      const before = await live()
      let chunks = 0
      await assert.rejects(
        () =>
          cases.copyCasesBulk({
            actorId: A,
            projectId,
            preset: 'clone',
            caseIds: sourceIds,
            buildingJobId: jobId,
            onChunkCommitted: async () => {
              chunks += 1
              if (chunks === 2) throw new Error('forced stop on the second chunk')
            },
          }),
        /Copy stopped after 1000 of 1001 cases/,
      )
      const [hidden] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE building_job_id = ?', [jobId])
      assert.equal(Number(hidden!.n), 1000)
      assert.equal(await live(), before)
      assert.equal(await audits('case.bulk_clone'), 0)
      await building.discardBuiltBy([jobId])
      const [left] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE building_job_id = ?', [jobId])
      assert.equal(Number(left!.n), 0)
      assert.equal(await live(), before)
    })

    it('a copy that completes shows every copy at once with one summary row; a retry writes no second', async () => {
      const jobId = createId()
      const before = await live()
      let hiddenAtLastChunk = -1
      const result = await cases.copyCasesBulk({
        actorId: A,
        projectId,
        preset: 'clone',
        caseIds: sourceIds,
        buildingJobId: jobId,
        onChunkCommitted: async (tx, progress) => {
          if (progress.committedChunks === 2) hiddenAtLastChunk = (await live()) - before
        },
      })
      assert.equal(result.count, 1001)
      assert.equal(hiddenAtLastChunk, 0)
      assert.equal(await live(), before + 1001)
      const [still] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE building_job_id IS NOT NULL AND project_id = ?', [projectId])
      assert.equal(Number(still!.n), 0)
      assert.equal(await audits('case.bulk_clone'), 1)
      // A retry after the last chunk: nothing left to reveal, no second summary row.
      await cases.copyCasesBulk({
        actorId: A,
        projectId,
        preset: 'clone',
        buildingJobId: jobId,
        resume: { candidateIds: sourceIds, skipped: [], progress: { committedChunks: 2, changed: 1001, kept: 0, keptRefs: [] } },
      })
      assert.equal(await audits('case.bulk_clone'), 1)
      assert.equal(await live(), before + 1001)
    })

    describe('BUG-562: a copy job that fails for good after its reveal counts as succeeded', () => {
      let targetId = ''
      let targetName = ''
      let bulk: typeof import('./BulkJobService')
      type JobState = { status: string; last_error: string | null; p: { phase?: string; message?: string; processed?: number; changedCount?: number } }
      const jobState = async (jobId: string) =>
        (await q<JobState>('SELECT status, last_error, progress_payload p FROM bulk_jobs WHERE id = ?', [jobId]))[0]!
      const liveIn = async (project: string) =>
        Number((await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ? AND is_archived = 0 AND recycled_at IS NULL', [project]))[0]!.n)

      before(async () => {
        bulk = await import('./BulkJobService')
        const { createProject } = await import('./ProjectService')
        targetName = `spec-building-target-${stamp}`
        targetId = (await createProject({ actorId: A, orgId: SEED_ORG_ID, slug: targetName, name: targetName })).id
      })

      after(async () => {
        if (!targetId) return
        await pool!.query('DELETE FROM bulk_jobs WHERE project_id IN (?, ?)', [projectId, targetId])
        await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [targetId])
        await pool!.query('UPDATE folders SET parent_id = NULL WHERE project_id = ?', [targetId])
        await pool!.query('DELETE FROM folders WHERE project_id = ?', [targetId])
        await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [targetId])
        await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [targetId])
        await pool!.query('DELETE FROM projects WHERE id = ?', [targetId])
      })

      async function drainUntilEnded(jobId: string): Promise<JobState> {
        for (let i = 0; i < 6; i++) {
          await bulk.drainBulkJobs({ limit: 20 })
          const state = await jobState(jobId)
          if (state.status === 'succeeded' || state.status === 'failed') return state
        }
        return jobState(jobId)
      }

      /** Runs the job to the end, then puts it back as a crash before the success write on its last attempt left it. */
      async function runThenCrash(payload: Record<string, unknown>): Promise<string> {
        const { id: jobId } = await bulk.enqueueBulkJob({ projectId, actorId: A, jobType: 'bulk_cases', payload })
        assert.equal((await drainUntilEnded(jobId)).status, 'succeeded')
        await pool!.query(
          `UPDATE bulk_jobs SET status = 'running', attempts = 3, locked_by = 'dead-worker', locked_at = NOW() - INTERVAL 11 MINUTE,
                  progress_payload = JSON_SET(progress_payload, '$.phase', 'updating', '$.message', 'Copying test cases…')
            WHERE id = ?`,
          [jobId],
        )
        return jobId
      }

      it('a Clone swept after its reveal says "Cloned 1001 test cases" and its copies are live', async () => {
        const before = await live()
        const jobId = await runThenCrash({ action: 'copy', preset: 'clone', caseIds: sourceIds })
        await bulk.drainBulkJobs({ limit: 20 })
        const state = await jobState(jobId)
        console.log(`BUG-562 clone: ${JSON.stringify(state)}`)
        assert.deepEqual(
          { status: state.status, last_error: state.last_error, phase: state.p.phase, message: state.p.message, processed: state.p.processed, changed: state.p.changedCount },
          { status: 'succeeded', last_error: null, phase: 'done', message: 'Cloned 1001 test cases', processed: 1001, changed: 1001 },
        )
        assert.equal(await live(), before + 1001)
      })

      it('a copy to another project swept after its reveal says "Copied 1001 test cases to <name>"', async () => {
        const before = await liveIn(targetId)
        const jobId = await runThenCrash({ action: 'copy', caseIds: sourceIds, targetProjectId: targetId, folderId: null })
        await bulk.drainBulkJobs({ limit: 20 })
        const state = await jobState(jobId)
        console.log(`BUG-562 transfer: ${JSON.stringify(state)}`)
        assert.deepEqual(
          { status: state.status, phase: state.p.phase, message: state.p.message },
          { status: 'succeeded', phase: 'done', message: `Copied 1001 test cases to ${targetName}` },
        )
        assert.equal(await liveIn(targetId), before + 1001)
      })

      it('a copy that fails for good before its reveal still says nothing was copied and leaves nothing', async () => {
        const before = await live()
        const { id: jobId } = await bulk.enqueueBulkJob({
          projectId,
          actorId: A,
          jobType: 'bulk_cases',
          payload: { action: 'copy', preset: 'copy', caseIds: sourceIds, folderId: liveFolderId },
        })
        await pool!.query('UPDATE bulk_jobs SET attempts = 2 WHERE id = ?', [jobId])
        failRevealStamp = true
        try {
          await bulk.drainBulkJobs({ limit: 20 })
        } finally {
          failRevealStamp = false
        }
        const state = await jobState(jobId)
        const [revealed] = await q<{ r: unknown }>("SELECT JSON_EXTRACT(payload, '$.revealed') AS r FROM bulk_jobs WHERE id = ?", [jobId])
        console.log(`BUG-562 before the reveal: ${JSON.stringify(state)}`)
        assert.deepEqual({ status: state.status, message: state.p.message }, { status: 'failed', message: 'Copy failed; nothing was copied.' })
        assert.equal(revealed!.r, null, 'no marker: the reveal rolled back')
        assert.equal(await live(), before)
        const [left] = await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE building_job_id = ?', [jobId])
        assert.equal(Number(left!.n), 0, 'its hidden copies were discarded')
      })
    })
  })
  describe('BUG-567: overlapping folder copies into one parent get different names', () => {
    let parentId = ''
    let folderX = ''
    const nameX = `X567 ${stamp}`
    const childNames = async (parent: string, liveOnly: boolean) =>
      (
        await q<{ name: string }>(
          `SELECT name FROM folders WHERE project_id = ? AND parent_id = ?${liveOnly ? ' AND recycled_at IS NULL' : ''} ORDER BY name`,
          [projectId, parent],
        )
      ).map((row) => row.name)

    before(async () => {
      const { db } = await import('../src/index')
      const { testCases } = await import('../schema')
      parentId = (await cases.createFolder({ actorId: A, projectId, name: `Parent 567 ${stamp}` })).id
      folderX = (await cases.createFolder({ actorId: A, projectId, name: nameX, parentId })).id
      const rows = Array.from({ length: 1001 }, (_, i) => ({
        id: createId(),
        caseRef: `X567-${i + 1}`,
        projectId,
        folderId: folderX,
        title: `X567 case ${i + 1}`,
        createdBy: A,
        position: i,
      }))
      for (let i = 0; i < rows.length; i += 500) await db.insert(testCases).values(rows.slice(i, i + 500))
    })

    it('a second copy planned while the first is still building takes the next name; both appear', async () => {
      const copy = (buildingJobId: string, extra: Partial<Parameters<typeof cases.copyCasesToProject>[0]> = {}) =>
        cases.copyCasesToProject({
          actorId: A,
          projectId,
          targetProjectId: projectId,
          targetFolderId: parentId,
          scope: { folderId: folderX },
          withFolders: true,
          buildingJobId,
          ...extra,
        })
      // The first copy commits its folder plan and its first chunk, hidden, then stops.
      const first = createId()
      let planned: import('./TestCaseService').CaseTransferResume | undefined
      let afterChunk1: import('./TestCaseService').TransferChunkProgress | undefined
      await assert.rejects(
        () =>
          copy(first, {
            onPlanCommitted: async (_tx, resume) => {
              planned = resume
            },
            onChunkCommitted: async (_tx, progress) => {
              if (progress.committedChunks === 1) afterChunk1 = progress
              else throw new Error('forced stop after the first chunk')
            },
          }),
        /forced stop/,
      )
      assert.ok(planned?.folders && afterChunk1)
      const [firstTop] = await q<{ name: string; building: string | null }>('SELECT name, building_job_id building FROM folders WHERE id = ?', [planned.folders.topFolderId])
      assert.deepEqual(firstTop, { name: `${nameX} (copy)`, building: first })
      assert.deepEqual(await childNames(parentId, true), [nameX], 'the first copy is hidden')

      // The second copy of X into the same parent, planned now, sees the first's hidden folder.
      const second = createId()
      const secondResult = await copy(second, {
        onPlanCommitted: async () => {},
      })
      const [secondTop] = await q<{ name: string }>('SELECT name FROM folders WHERE id = ?', [secondResult.transfer.topFolderId])
      console.log(`BUG-567 names: ${JSON.stringify({ first: firstTop!.name, second: secondTop!.name })}`)
      assert.equal(secondTop!.name, `${nameX} (copy) (2)`)

      // The first finishes; both copies are there, each with its own name and every case.
      await copy(first, { resume: { ...planned, progress: afterChunk1 } })
      assert.deepEqual(await childNames(parentId, true), [nameX, `${nameX} (copy)`, `${nameX} (copy) (2)`])
      const counts = await q<{ name: string; n: number }>(
        `SELECT f.name, COUNT(c.id) n FROM folders f LEFT JOIN test_cases c ON c.folder_id = f.id AND c.recycled_at IS NULL
          WHERE f.parent_id = ? GROUP BY f.id, f.name ORDER BY f.name`,
        [parentId],
      )
      assert.deepEqual(counts.map((row) => Number(row.n)), [1001, 1001, 1001])
    })

    it('a copy into a parent with a binned (not building) "X (copy)" still takes "X (copy)"', async () => {
      const parent2 = (await cases.createFolder({ actorId: A, projectId, name: `Parent 567b ${stamp}` })).id
      const small = (await cases.createFolder({ actorId: A, projectId, name: 'Y567', parentId: parent2 })).id
      await cases.createCase({ actorId: A, projectId, title: 'Y567 case', folderId: small })
      const binned = (await cases.createFolder({ actorId: A, projectId, name: 'Y567 (copy)', parentId: parent2 })).id
      await pool!.query('UPDATE folders SET recycled_at = NOW(), recycled_by = ? WHERE id = ?', [A, binned])
      const result = await cases.copyCasesToProject({
        actorId: A,
        projectId,
        targetProjectId: projectId,
        targetFolderId: parent2,
        scope: { folderId: small },
        withFolders: true,
      })
      const [top] = await q<{ name: string }>('SELECT name FROM folders WHERE id = ?', [result.transfer.topFolderId])
      assert.equal(top!.name, 'Y567 (copy)')
    })
  })

  describe('BUG-547: a later drain clears building rows of failed or purged jobs', () => {
    type Job = { id: string; folderId: string; childFolderId: string; caseIds: string[] }
    const jobs: Record<'failedOld' | 'missing' | 'failedNew' | 'running' | 'succeeded', Job> = {
      failedOld: { id: '', folderId: '', childFolderId: '', caseIds: [] },
      missing: { id: '', folderId: '', childFolderId: '', caseIds: [] },
      failedNew: { id: '', folderId: '', childFolderId: '', caseIds: [] },
      running: { id: '', folderId: '', childFolderId: '', caseIds: [] },
      succeeded: { id: '', folderId: '', childFolderId: '', caseIds: [] },
    }
    const rowsOf = async (jobId: string) => ({
      cases: Number((await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE building_job_id = ?', [jobId]))[0]!.n),
      folders: Number((await q<{ n: number }>('SELECT COUNT(*) AS n FROM folders WHERE building_job_id = ?', [jobId]))[0]!.n),
    })
    const discardRows = async (jobId: string) =>
      Number(
        (await q<{ n: number }>(
          "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'case.build_discarded' AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.jobId')) = ?",
          [jobId],
        ))[0]!.n,
      )
    async function jobRow(jobId: string, status: string, extra: string) {
      await pool!.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, status, payload, ready, attempts, ${extra ? 'locked_by, locked_at, finished_at' : 'finished_at'})
         VALUES (?, ?, ?, 'bulk_cases', ?, JSON_OBJECT('action', 'copy'), 0, 1, ${extra || 'NULL'})`,
        [jobId, projectId, A, status],
      )
    }

    before(async () => {
      for (const [tag, job] of Object.entries(jobs)) await buildFor(job, `547${tag}`)
      await jobRow(jobs.failedOld.id, 'failed', '')
      await pool!.query('UPDATE bulk_jobs SET finished_at = NOW() - INTERVAL 11 MINUTE WHERE id = ?', [jobs.failedOld.id])
      await jobRow(jobs.failedNew.id, 'failed', '')
      await pool!.query('UPDATE bulk_jobs SET finished_at = NOW() - INTERVAL 1 MINUTE WHERE id = ?', [jobs.failedNew.id])
      await jobRow(jobs.running.id, 'running', `'spec-worker', NOW(), NULL`)
      await jobRow(jobs.succeeded.id, 'succeeded', '')
      await pool!.query('UPDATE bulk_jobs SET finished_at = NOW() - INTERVAL 11 MINUTE WHERE id = ?', [jobs.succeeded.id])
      // jobs.missing has no bulk_jobs row: purged after its 14 days.
    })

    it('one drain deletes the rows of a job failed 10+ minutes ago and of a missing job, and nothing else', async () => {
      for (const job of Object.values(jobs)) assert.deepEqual(await rowsOf(job.id), { cases: 2, folders: 2 })
      const { drainBulkJobs } = await import('./BulkJobService')
      await drainBulkJobs({ limit: 1 })
      for (const job of [jobs.failedOld, jobs.missing]) {
        assert.deepEqual(await rowsOf(job.id), { cases: 0, folders: 0 })
        assert.equal(await discardRows(job.id), 1, 'one case.build_discarded row')
      }
      for (const job of [jobs.failedNew, jobs.running, jobs.succeeded]) {
        assert.deepEqual(await rowsOf(job.id), { cases: 2, folders: 2 })
        assert.equal(await discardRows(job.id), 0)
      }
      // A second sweep finds nothing more of theirs.
      assert.deepEqual(await building.discardOrphanedBuilds({ olderThanMinutes: 10 }), [])
    })

    it('reads the building_job_id indexes, never a scan of test_cases or folders', async () => {
      const { db } = await import('../src/index')
      const { sql } = await import('drizzle-orm')
      const result = await db.execute(sql`EXPLAIN ${building.orphanedBuildJobIdsQuery(10)}`)
      const plan = ((Array.isArray(result) ? result[0] : result) as unknown as Array<Record<string, unknown>>).map((row) => ({
        table: row.table,
        type: row.type,
        key: row.key,
        rows: row.rows,
        Extra: row.Extra,
      }))
      console.log(`BUG-547 EXPLAIN: ${JSON.stringify(plan)}`)
      for (const row of plan.filter((r) => r.table === 'test_cases' || r.table === 'folders')) {
        assert.notEqual(row.type, 'ALL', `${row.table} is scanned`)
        assert.ok(String(row.key).includes('building_job'), `${row.table} uses its building_job index`)
      }
    })
  })

  describe('BUG-565: discards that keep failing never hold the orphan sweep', () => {
    const failing: string[] = []
    let healthy = ''
    const rowsOf = async (jobId: string) => ({
      cases: Number((await q<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE building_job_id = ?', [jobId]))[0]!.n),
      folders: Number((await q<{ n: number }>('SELECT COUNT(*) AS n FROM folders WHERE building_job_id = ?', [jobId]))[0]!.n),
    })
    /** A failed copy job's row, finished `minutesAgo` minutes ago. */
    async function failedJob(minutesAgo: number): Promise<string> {
      const id = createId()
      await pool!.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, status, payload, ready, attempts, finished_at)
         VALUES (?, ?, ?, 'bulk_cases', 'failed', JSON_OBJECT('action', 'copy'), 0, 3, NOW() - INTERVAL ? MINUTE)`,
        [id, projectId, A, minutesAgo],
      )
      return id
    }
    /** A job that built one hidden folder only: its discard deletes no case, so it never meets the forced failure. */
    async function folderOnly(jobId: string, tag: string) {
      const { db } = await import('../src/index')
      const { folders } = await import('../schema')
      await db.insert(folders).values({ id: createId(), projectId, name: `Orphan ${tag}`, ...building.buildingFolderValues(jobId) })
    }

    before(async () => {
      building.resetOrphanedBuildBackoffForTests()
      // 21 failed jobs whose discard always fails (they built cases), the oldest; one healthy failed job, the newest.
      for (let i = 0; i < 21; i++) {
        const job = { id: '', folderId: '', childFolderId: '', caseIds: [] as string[] }
        await buildFor(job, `565f${i}`)
        await pool!.query('INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, status, payload, ready, attempts, finished_at) VALUES (?, ?, ?, \'bulk_cases\', \'failed\', JSON_OBJECT(\'action\', \'copy\'), 0, 3, NOW() - INTERVAL ? MINUTE)', [job.id, projectId, A, 60 - i])
        failing.push(job.id)
      }
      healthy = await failedJob(15)
      await folderOnly(healthy, '565healthy')
    })

    after(async () => {
      failCaseDeletes = false
      building.resetOrphanedBuildBackoffForTests()
      await building.discardBuiltBy(failing)
      await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [[...failing, healthy]])
    })

    it('a healthy orphan behind 21 that always fail is discarded within two sweeps', async () => {
      failCaseDeletes = true
      const seen: Array<{ sweep: number; discarded: string[]; healthyLeft: number }> = []
      try {
        for (let sweep = 1; sweep <= 2 && (await rowsOf(healthy)).folders > 0; sweep++) {
          const out = await building.discardOrphanedBuilds({ olderThanMinutes: 10 })
          seen.push({ sweep, discarded: out.map((row) => row.jobId), healthyLeft: (await rowsOf(healthy)).folders })
        }
      } finally {
        failCaseDeletes = false
      }
      console.log(`BUG-565 sweeps: ${JSON.stringify(seen)}`)
      assert.deepEqual(await rowsOf(healthy), { cases: 0, folders: 0 })
      assert.ok(seen.length <= 2)
      for (const id of failing) assert.equal((await rowsOf(id)).cases, 2, 'the failing jobs kept their rows')
      // Every failing job tried is backed off: a third sweep, failures or not, picks none of them now.
      const third = await building.discardOrphanedBuilds({ olderThanMinutes: 10 })
      assert.deepEqual(third.filter((row) => failing.includes(row.jobId)), [])
    })

    it('the oldest orphan goes first', async () => {
      building.resetOrphanedBuildBackoffForTests()
      // The 21 failing jobs are older still (60 to 40 minutes): with limit 1 each sweep backs one off, then the two go.
      const older = await failedJob(35)
      const newer = await failedJob(20)
      await folderOnly(older, '565older')
      await folderOnly(newer, '565newer')
      failCaseDeletes = true
      try {
        const order: string[] = []
        for (let i = 0; i < 30 && ((await rowsOf(older)).folders > 0 || (await rowsOf(newer)).folders > 0); i++) {
          const out = await building.discardOrphanedBuilds({ olderThanMinutes: 10, limit: 1 })
          for (const row of out) if (row.jobId === older || row.jobId === newer) order.push(row.jobId === older ? 'older' : 'newer')
        }
        assert.deepEqual(order, ['older', 'newer'])
      } finally {
        failCaseDeletes = false
        await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?, ?)', [older, newer])
      }
    })

    it('with a skip list the sweep still reads the building_job_id indexes', async () => {
      const { db } = await import('../src/index')
      const { sql } = await import('drizzle-orm')
      const result = await db.execute(sql`EXPLAIN ${building.orphanedBuildJobIdsQuery(10, [createId(), createId()])}`)
      const plan = ((Array.isArray(result) ? result[0] : result) as unknown as Array<Record<string, unknown>>).map((row) => ({
        table: row.table,
        type: row.type,
        key: row.key,
        rows: row.rows,
        Extra: row.Extra,
      }))
      console.log(`BUG-565 EXPLAIN: ${JSON.stringify(plan)}`)
      for (const row of plan.filter((r) => r.table === 'test_cases' || r.table === 'folders')) {
        assert.notEqual(row.type, 'ALL', `${row.table} is scanned`)
        assert.ok(String(row.key).includes('building_job'), `${row.table} uses its building_job index`)
      }
    })
  })
})
