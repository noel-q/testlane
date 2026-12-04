/**
 * WI-163: deleting a folder asks whether its test cases are deleted too. The dialog's server counts
 * (previewFolderRecycle), `cases: 'keep'` (today's behaviour) and `cases: 'delete'` (the cases go to the case
 * recycle bin with the folder, keeping their folder_id; cases with run results move to No folder), a single
 * restore while the folder is binned (back to No folder), and the recycle_folder job for 1,000+ cases.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   pnpm test:folder-recycle-db
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { sql } from 'drizzle-orm'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type CaseRow = {
  id: string
  folder_id: string | null
  recycled_at: Date | null
  is_archived: number
  archived_before_recycle: number | null
}

describe('a folder delete asks about its test cases (WI-163)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let runs: typeof import('./TestRunService')
  let bulk: typeof import('./BulkJobService')
  const stamp = Date.now().toString(36)
  const projectIds: string[] = []
  let refSeq = 0

  before(async () => {
    cases = await import('./TestCaseService')
    runs = await import('./TestRunService')
    bulk = await import('./BulkJobService')
  })

  after(async () => {
    for (const projectId of projectIds) {
      await pool!.query('DELETE FROM bulk_jobs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_runs WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM folders WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM notifications WHERE project_id = ?', [projectId]).catch(() => undefined)
      await pool!.query('DELETE FROM ref_counters WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    await pool?.end()
  })

  async function query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await pool!.query(sql, params)
    return rows as T[]
  }

  async function newProject(tag: string): Promise<string> {
    const { createProject } = await import('./ProjectService')
    const slug = `spec-frc-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    const id = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    projectIds.push(id)
    return id
  }

  async function folder(projectId: string, name: string, parentId: string | null = null): Promise<string> {
    const id = createId()
    await pool!.query('INSERT INTO folders (id, project_id, parent_id, name) VALUES (?, ?, ?, ?)', [id, projectId, parentId, name])
    return id
  }

  async function addCases(
    projectId: string,
    folderId: string | null,
    count: number,
    opts: { archived?: boolean; binned?: boolean } = {},
  ): Promise<string[]> {
    const ids: string[] = []
    const rows: unknown[][] = []
    for (let i = 0; i < count; i += 1) {
      const id = createId()
      ids.push(id)
      refSeq += 1
      rows.push([
        id,
        `FR${stamp}-${refSeq}`,
        projectId,
        `Case ${refSeq}`,
        folderId,
        refSeq,
        opts.archived || opts.binned ? 1 : 0,
        opts.binned ? new Date() : null,
        opts.binned ? 0 : null,
      ])
    }
    for (let i = 0; i < rows.length; i += 1000) {
      await pool!.query(
        'INSERT INTO test_cases (id, case_ref, project_id, title, folder_id, position, is_archived, recycled_at, archived_before_recycle) VALUES ?',
        [rows.slice(i, i + 1000)],
      )
    }
    return ids
  }

  /** A run holding `caseId` with a recorded result (a run case not `not_run`, VF-19's first signal). */
  async function recordResult(projectId: string, caseId: string): Promise<void> {
    const run = await runs.createRun({ projectId, createdBy: SEED_ADMIN_ID, name: `Results ${stamp}`, caseIds: [caseId] })
    await pool!.query(`UPDATE test_run_cases SET status = 'pass' WHERE test_run_id = ? AND test_case_id = ?`, [run.id, caseId])
  }

  /**
   * A folder with a subfolder holding 3 live cases, 1 archived, 1 with a recorded run result and 1 already in the
   * case recycle bin (deleted while it was in the folder).
   */
  async function fixture(tag: string) {
    const projectId = await newProject(tag)
    const top = await folder(projectId, 'Top')
    const sub = await folder(projectId, 'Sub', top)
    const live = [...(await addCases(projectId, top, 2)), ...(await addCases(projectId, sub, 1))]
    const [archived] = await addCases(projectId, sub, 1, { archived: true })
    const [withResults] = await addCases(projectId, top, 1)
    const [binned] = await addCases(projectId, top, 1, { binned: true })
    await recordResult(projectId, withResults!)
    return { projectId, top, sub, live, archived: archived!, withResults: withResults!, binned: binned! }
  }

  async function caseRows(ids: string[]): Promise<Map<string, CaseRow>> {
    const rows = await query<CaseRow>(
      'SELECT id, folder_id, recycled_at, is_archived, archived_before_recycle FROM test_cases WHERE id IN (?)',
      [ids],
    )
    return new Map(rows.map((row) => [row.id, row]))
  }

  async function lastFolderAudit(folderId: string): Promise<Record<string, unknown>> {
    const [row] = await query<{ metadata: string | Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'folder.recycled' ORDER BY created_at DESC LIMIT 1`,
      [folderId],
    )
    assert.ok(row, 'a folder.recycled audit row')
    return typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata
  }

  const folderRecycled = async (id: string) =>
    (await query<{ r: Date | null }>('SELECT recycled_at AS r FROM folders WHERE id = ?', [id]))[0]!.r !== null

  it('the preview counts the subtree, archived included, binned left out', async () => {
    const f = await fixture('preview')
    const preview = await cases.previewFolderRecycle({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top })
    assert.deepEqual(preview, { subfolderCount: 1, caseCount: 5, archivedCount: 1, withResultsCount: 1 })
  })

  it('a Viewer (no testCases.delete) is refused the preview and the delete (the routes answer 403)', async () => {
    const { InsufficientPermissionsError } = await import('../src/rbac/assert-min-role')
    // The seed's Viewer on the Demo Project (hana.lindqvist@), and one of its folders.
    const viewerId = '01SEED00000000000000000008'
    const demoProjectId = '01SEED00000000000000000016'
    const [demoFolder] = await query<{ id: string }>(
      'SELECT id FROM folders WHERE project_id = ? AND recycled_at IS NULL LIMIT 1',
      [demoProjectId],
    )
    assert.ok(demoFolder, 'the Demo Project has a folder')
    await assert.rejects(
      cases.previewFolderRecycle({ actorId: viewerId, projectId: demoProjectId, folderId: demoFolder.id }),
      InsufficientPermissionsError,
    )
    await assert.rejects(
      cases.recycleFolder({ actorId: viewerId, projectId: demoProjectId, folderId: demoFolder.id, cases: 'delete' }),
      InsufficientPermissionsError,
    )
  })

  it('cases: keep moves all six to No folder and bins none (the default, as before)', async () => {
    const f = await fixture('keep')
    const all = [...f.live, f.archived, f.withResults, f.binned]
    const result = await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top, cases: 'keep' })
    assert.equal(result.unfiledCaseCount, 6)
    assert.equal(result.recycledCaseCount, 0)
    const rows = await caseRows(all)
    for (const id of all) assert.equal(rows.get(id)!.folder_id, null, 'every case is in No folder')
    for (const id of [...f.live, f.archived, f.withResults]) assert.equal(rows.get(id)!.recycled_at, null, 'none newly binned')
    assert.ok(await folderRecycled(f.top))
    assert.ok(await folderRecycled(f.sub))
    const audit = await lastFolderAudit(f.top)
    assert.equal(audit.cases, 'keep')
    assert.equal(audit.unfiledCaseCount, 6)
    assert.equal(audit.recycledCaseCount, 0)
  })

  it('no cases option behaves as keep', async () => {
    const f = await fixture('default')
    const result = await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top })
    assert.equal(result.unfiledCaseCount, 6)
    assert.equal(result.recycledCaseCount, 0)
    assert.equal((await lastFolderAudit(f.top)).cases, 'keep')
  })

  it('cases: delete bins four with their folder kept; results and the already-binned one go to No folder', async () => {
    const f = await fixture('delete')
    const result = await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top, cases: 'delete' })
    assert.equal(result.recycledCaseCount, 4)
    assert.equal(result.unfiledCaseCount, 2)
    assert.equal(result.keptCaseCount, 1)
    const rows = await caseRows([...f.live, f.archived, f.withResults, f.binned])
    for (const id of [...f.live, f.archived]) {
      const row = rows.get(id)!
      assert.ok(row.recycled_at, 'binned')
      assert.notEqual(row.folder_id, null, 'keeps its folder')
    }
    assert.equal(rows.get(f.archived)!.archived_before_recycle, 1, 'the archived case goes back to Archived on restore')
    assert.equal(rows.get(f.live[0]!)!.archived_before_recycle, 0)
    assert.equal(rows.get(f.withResults)!.folder_id, null)
    assert.equal(rows.get(f.withResults)!.recycled_at, null, 'a case with results stays in the library')
    assert.equal(rows.get(f.binned)!.folder_id, null, 'already binned: unfiled, as before')
    assert.ok(await folderRecycled(f.top))
    assert.ok(await folderRecycled(f.sub))
    const audit = await lastFolderAudit(f.top)
    assert.equal(audit.cases, 'delete')
    assert.equal(audit.recycledCaseCount, 4)
    assert.equal(audit.unfiledCaseCount, 2)
    const [chunkAudit] = await query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM audit_log WHERE project_id = ? AND action = 'case.bulk_recycled' AND JSON_EXTRACT(metadata, '$.source') = 'folder_delete'`,
      [f.projectId],
    )
    assert.equal(Number(chunkAudit!.n), 1, 'one case.bulk_recycled row for the chunk')

    // The folder recycle bin row carries both counts.
    const binRows = await cases.listFoldersInRecycleBin(f.projectId)
    const row = binRows.find((r) => r.entityId === f.top)
    assert.equal(row?.recycledCaseCount, 4)
    assert.equal(row?.unfiledCaseCount, 2)

    // A single restore while the folder is binned comes back to No folder, in the library.
    const restored = await cases.restoreCase({ actorId: SEED_ADMIN_ID, projectId: f.projectId, caseId: f.live[0]! })
    assert.equal(restored.movedToNoFolder, true)
    const after = (await caseRows([f.live[0]!])).get(f.live[0]!)!
    assert.equal(after.folder_id, null)
    assert.equal(after.recycled_at, null)
    assert.equal(after.is_archived, 0)
  })

  it('a bulk restore from the case bin also sends cases whose folder is binned to No folder', async () => {
    const f = await fixture('bulkrestore')
    await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top, cases: 'delete' })
    const result = await cases.restoreRecycledCasesBulk({ actorId: SEED_ADMIN_ID, projectId: f.projectId, caseIds: [f.live[1]!, f.archived] })
    assert.equal(result.count, 2)
    const rows = await caseRows([f.live[1]!, f.archived])
    assert.equal(rows.get(f.live[1]!)!.folder_id, null)
    assert.equal(rows.get(f.archived)!.folder_id, null)
    assert.equal(rows.get(f.archived)!.is_archived, 1, 'back to Archived')
  })

  it('a folder purge leaves the binned cases with no folder (the foreign key sets it NULL)', async () => {
    const f = await fixture('purge')
    await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top, cases: 'delete' })
    await cases.purgeFolderNow(SEED_ADMIN_ID, f.projectId, f.top)
    const rows = await caseRows([...f.live, f.archived])
    for (const id of [...f.live, f.archived]) assert.equal(rows.get(id)!.folder_id, null)
  })

  it('restoring the folder brings back the four deleted with it; the one with results stays in No folder', async () => {
    const f = await fixture('restore')
    await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top, cases: 'delete' })
    const result = await cases.restoreFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top })
    assert.equal(result.restoredFolderCount, 2)
    assert.equal(result.restoredCaseCount, 4)
    const rows = await caseRows([...f.live, f.archived, f.withResults, f.binned])
    assert.equal(rows.get(f.live[0]!)!.folder_id, f.top)
    assert.equal(rows.get(f.live[1]!)!.folder_id, f.top)
    assert.equal(rows.get(f.live[2]!)!.folder_id, f.sub)
    for (const id of f.live) {
      assert.equal(rows.get(id)!.recycled_at, null)
      assert.equal(rows.get(id)!.is_archived, 0, 'back in the library')
    }
    assert.equal(rows.get(f.archived)!.folder_id, f.sub)
    assert.equal(rows.get(f.archived)!.recycled_at, null)
    assert.equal(rows.get(f.archived)!.is_archived, 1, 'back in Archived')
    assert.equal(rows.get(f.withResults)!.folder_id, null, 'kept by the delete: stays in No folder')
    assert.ok(rows.get(f.binned)!.recycled_at, 'binned before the delete: still in the bin')
    assert.equal(rows.get(f.binned)!.folder_id, null)
    const [audit] = await query<{ metadata: string | Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'folder.restored' ORDER BY created_at DESC LIMIT 1`,
      [f.top],
    )
    const metadata = typeof audit!.metadata === 'string' ? JSON.parse(audit!.metadata) : audit!.metadata
    assert.equal(metadata.restoredCaseCount, 4)
  })

  it('a case restored on its own before the folder restore stays in No folder and is not counted', async () => {
    const f = await fixture('early')
    await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top, cases: 'delete' })
    await cases.restoreCase({ actorId: SEED_ADMIN_ID, projectId: f.projectId, caseId: f.live[0]! })
    const result = await cases.restoreFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top })
    assert.equal(result.restoredCaseCount, 3)
    const rows = await caseRows([f.live[0]!, f.live[1]!])
    assert.equal(rows.get(f.live[0]!)!.folder_id, null, 'stays in No folder')
    assert.equal(rows.get(f.live[1]!)!.folder_id, f.top)
  })

  it('a folder deleted with "keep" comes back empty: its cases stay in No folder', async () => {
    const f = await fixture('keeprestore')
    await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top, cases: 'keep' })
    const result = await cases.restoreFolder({ actorId: SEED_ADMIN_ID, projectId: f.projectId, folderId: f.top })
    assert.equal(result.restoredCaseCount, 0)
    const rows = await caseRows(f.live)
    for (const id of f.live) assert.equal(rows.get(id)!.folder_id, null)
  })

  for (const parentChoice of ['keep', 'delete'] as const) {
    it(`a subfolder deleted with its cases, then its parent deleted (${parentChoice}): restoring the parent brings the subfolder's cases back (review fix)`, async () => {
      const projectId = await newProject(`nested-${parentChoice}`)
      const parent = await folder(projectId, 'Parent')
      const sub = await folder(projectId, 'Sub', parent)
      const subCases = await addCases(projectId, sub, 3)
      const parentCases = await addCases(projectId, parent, 2)
      await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId, folderId: sub, cases: 'delete' })
      const preview = await cases.previewFolderRecycle({ actorId: SEED_ADMIN_ID, projectId, folderId: parent })
      assert.equal(preview.caseCount, 2, "the binned subfolder's cases aren't the parent delete's")
      const deleted = await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId, folderId: parent, cases: parentChoice })
      assert.equal(deleted.unfiledCaseCount, parentChoice === 'keep' ? 2 : 0)
      let rows = await caseRows(subCases)
      for (const id of subCases) assert.equal(rows.get(id)!.folder_id, sub, 'the parent delete leaves their folder link')

      const restored = await cases.restoreFolder({ actorId: SEED_ADMIN_ID, projectId, folderId: parent })
      assert.equal(restored.restoredFolderCount, 2)
      assert.equal(restored.restoredCaseCount, parentChoice === 'keep' ? 3 : 5)
      rows = await caseRows([...subCases, ...parentCases])
      for (const id of subCases) {
        assert.equal(rows.get(id)!.folder_id, sub, 'back in the subfolder')
        assert.equal(rows.get(id)!.recycled_at, null)
      }
      for (const id of parentCases) {
        assert.equal(rows.get(id)!.folder_id, parentChoice === 'keep' ? null : parent)
        assert.equal(rows.get(id)!.recycled_at, null)
      }
    })
  }

  it('a 1,000-case subtree comes back through the restore_folder job', async () => {
    const projectId = await newProject('restorejob')
    const top = await folder(projectId, 'Big back')
    const sub = await folder(projectId, 'Big back sub', top)
    const ids = [...(await addCases(projectId, top, 700)), ...(await addCases(projectId, sub, 300))]
    await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId, folderId: top, cases: 'delete' })
    assert.equal(await cases.countFolderRestoreCases({ actorId: SEED_ADMIN_ID, projectId, folderId: top }), 1000)
    // What the restore route does at the threshold: the folders now and the job for the cases, in one transaction (BUG-499).
    const restored = await cases.restoreFolder({
      actorId: SEED_ADMIN_ID,
      projectId,
      folderId: top,
      deferCases: (tx, restoredFolderIds) =>
        bulk.enqueueBulkJob(
          {
            projectId,
            actorId: SEED_ADMIN_ID,
            jobType: 'bulk_cases',
            payload: { action: 'restore_folder', scope: { folderId: top }, withFolders: true, restoredFolderIds },
          },
          tx,
        ),
    })
    assert.equal(restored.restoredCaseCount, 0)
    assert.ok(!(await folderRecycled(top)) && !(await folderRecycled(sub)), 'folders back')
    const job = restored.job!
    assert.ok(job, 'the job comes back with the result')
    const [audit] = await query<{ metadata: unknown }>(
      "SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'folder.restored' ORDER BY created_at DESC LIMIT 1",
      [top],
    )
    const meta = (typeof audit!.metadata === 'string' ? JSON.parse(audit!.metadata) : audit!.metadata) as Record<string, unknown>
    assert.equal(meta.jobId, job.id, 'folder.restored names the job')
    assert.equal(meta.casesByJob, true)
    // The job holds the restored subtree until the cases are back.
    await assert.rejects(
      cases.updateFolder({ actorId: SEED_ADMIN_ID, projectId, folderId: sub, patch: { name: 'Renamed' } }),
      (err: unknown) => (err as { code?: string }).code === 'JOB_IN_PROGRESS',
    )
    for (let i = 0; i < 20; i += 1) {
      const [row] = await query<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [job.id])
      if (row!.status === 'succeeded' || row!.status === 'failed') break
      await bulk.drainBulkJobs({ limit: 5 })
    }
    const [done] = await query<{ status: string; last_error: string | null; message: string | null }>(
      `SELECT status, last_error, JSON_UNQUOTE(JSON_EXTRACT(progress_payload, '$.message')) AS message FROM bulk_jobs WHERE id = ?`,
      [job.id],
    )
    assert.equal(done!.status, 'succeeded', done!.last_error ?? '')
    assert.equal(done!.message, 'Restored 1000 test cases into their folders')
    const rows = await caseRows(ids)
    for (const id of ids) {
      assert.equal(rows.get(id)!.recycled_at, null)
      assert.notEqual(rows.get(id)!.folder_id, null)
    }
  })

  it('a refused restore_folder job leaves the folders and their cases in the bin (BUG-499)', async () => {
    const projectId = await newProject('restorerefused')
    const top = await folder(projectId, 'Refused back')
    const sub = await folder(projectId, 'Refused back sub', top)
    const ids = [...(await addCases(projectId, top, 700)), ...(await addCases(projectId, sub, 300))]
    await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId, folderId: top, cases: 'delete' })
    const auditsBefore = (await query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'folder.restored'",
      [top],
    ))[0]!.n
    await assert.rejects(
      cases.restoreFolder({
        actorId: SEED_ADMIN_ID,
        projectId,
        folderId: top,
        deferCases: async (tx, restoredFolderIds) => {
          // The project is archived after the permission check, before the job is queued.
          await tx.execute(sql`UPDATE projects SET status = 'archived' WHERE id = ${projectId}`)
          return bulk.enqueueBulkJob(
            {
              projectId,
              actorId: SEED_ADMIN_ID,
              jobType: 'bulk_cases',
              payload: { action: 'restore_folder', scope: { folderId: top }, withFolders: true, restoredFolderIds },
            },
            tx,
          )
        },
      }),
      (err: unknown) => (err as { code?: string }).code === 'PROJECT_NOT_ACTIVE',
    )
    assert.ok((await folderRecycled(top)) && (await folderRecycled(sub)), 'both folders still in the bin')
    const rows = await caseRows(ids)
    for (const id of ids) assert.notEqual(rows.get(id)!.recycled_at, null, 'every case still binned')
    const jobs = await query<{ n: number }>('SELECT COUNT(*) AS n FROM bulk_jobs WHERE project_id = ?', [projectId])
    assert.equal(Number(jobs[0]!.n), 0, 'no job row')
    const auditsAfter = (await query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'folder.restored'",
      [top],
    ))[0]!.n
    assert.equal(Number(auditsAfter), Number(auditsBefore), 'no folder.restored row')
    const [project] = await query<{ status: string }>('SELECT status FROM projects WHERE id = ?', [projectId])
    assert.equal(project!.status, 'active', 'the archive rolled back with the restore')
  })

  it('a 1,000-case subtree runs as a recycle_folder job that holds the subtree until it ends', async () => {
    const projectId = await newProject('job')
    const top = await folder(projectId, 'Big')
    const sub = await folder(projectId, 'Big sub', top)
    const ids = [...(await addCases(projectId, top, 600)), ...(await addCases(projectId, sub, 400))]
    const preview = await cases.previewFolderRecycle({ actorId: SEED_ADMIN_ID, projectId, folderId: top })
    assert.equal(preview.caseCount - preview.withResultsCount, bulk.BULK_JOB_SYNC_THRESHOLD, 'at the threshold: a job')

    const job = await bulk.enqueueBulkJob({
      projectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'bulk_cases',
      payload: { action: 'recycle_folder', scope: { folderId: top }, withFolders: true },
    })
    // While it is queued, a case in the subtree can't be deleted, nor the folder renamed.
    await assert.rejects(
      cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId, caseId: ids[700]! }),
      (err: unknown) => (err as { code?: string }).code === 'JOB_IN_PROGRESS',
    )
    await assert.rejects(
      cases.updateFolder({ actorId: SEED_ADMIN_ID, projectId, folderId: sub, patch: { name: 'Renamed' } }),
      (err: unknown) => (err as { code?: string }).code === 'JOB_IN_PROGRESS',
    )

    for (let i = 0; i < 20; i += 1) {
      const [row] = await query<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [job.id])
      if (row!.status === 'succeeded' || row!.status === 'failed') break
      await bulk.drainBulkJobs({ limit: 5 })
    }
    const [done] = await query<{ status: string; last_error: string | null; message: string | null }>(
      `SELECT status, last_error, JSON_UNQUOTE(JSON_EXTRACT(progress_payload, '$.message')) AS message FROM bulk_jobs WHERE id = ?`,
      [job.id],
    )
    assert.equal(done!.status, 'succeeded', done!.last_error ?? '')
    assert.equal(done!.message, 'Deleted the folder; 1000 test cases moved to the Recycle Bin')
    const [binned] = await query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ? AND recycled_at IS NOT NULL AND folder_id IS NOT NULL',
      [projectId],
    )
    assert.equal(Number(binned!.n), 1000, 'every case binned, folder kept')
    assert.ok(await folderRecycled(top))
    assert.ok(await folderRecycled(sub))
    const audit = await lastFolderAudit(top)
    assert.equal(audit.cases, 'delete')
    assert.equal(audit.recycledCaseCount, 1000)
  })
})
