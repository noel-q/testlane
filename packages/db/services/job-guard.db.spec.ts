/**
 * BUG-227: the folders an active background job holds (src/bulk-jobs/job-guard.ts), and the
 * folder services refusing them. Jobs are inserted as `running` rows the drain never claims.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/job-guard.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('background jobs hold their folders and imports take turns (BUG-227, BUG-229, BUG-230)', { skip }, () => {
  let guard: typeof import('../src/bulk-jobs/job-guard')
  let cases: typeof import('./TestCaseService')
  let createProject: typeof import('./ProjectService').createProject
  const jobIds: string[] = []
  const stamp = Date.now().toString(36)

  before(async () => {
    guard = await import('../src/bulk-jobs/job-guard')
    cases = await import('./TestCaseService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  async function folder(projectId: string, name: string, parentId: string | null = null): Promise<string> {
    const id = createId()
    await pool!.query('INSERT INTO folders (id, project_id, parent_id, name) VALUES (?, ?, ?, ?)', [id, projectId, parentId, name])
    return id
  }

  async function job(input: {
    projectId: string
    jobType: string
    payload: Record<string, unknown>
    progress?: Record<string, unknown>
    status?: string
  }): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, progress_payload, status, ready, attempts, locked_at, locked_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, NOW(), 'qa')`,
      [
        id,
        input.projectId,
        SEED_ADMIN_ID,
        input.jobType,
        JSON.stringify(input.payload),
        input.progress ? JSON.stringify(input.progress) : null,
        input.status ?? 'running',
      ],
    )
    jobIds.push(id)
    return id
  }

  const finish = (id: string) => pool!.query(`UPDATE bulk_jobs SET status = 'succeeded', finished_at = NOW() WHERE id = ?`, [id])

  it('bulk_cases holds its scope folder and its destination', async () => {
    const p = await newProject('scope')
    const [scope, dest, other] = [await folder(p, 'Scope'), await folder(p, 'Dest'), await folder(p, 'Other')]
    await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: scope }, folderId: dest } })
    const held = await guard.heldFolderIds(p)
    assert.ok(held.has(scope))
    assert.ok(held.has(dest))
    assert.ok(!held.has(other))
  })

  it('an unplanned folder copy holds the live subtree, then its resolved folders', async () => {
    const p = await newProject('subtree')
    const top = await folder(p, 'Top')
    const child = await folder(p, 'Child', top)
    const grandchild = await folder(p, 'Grandchild', child)
    const id = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'copy', scope: { folderId: top }, withFolders: true, targetProjectId: p } })
    let held = await guard.heldFolderIds(p)
    for (const f of [top, child, grandchild]) assert.ok(held.has(f), 'live subtree before the plan')

    const copyTop = await folder(p, 'Top (copy)')
    const copyChild = await folder(p, 'Child', copyTop)
    const folderMap = { [top]: copyTop, [child]: copyChild }
    await pool!.query(`UPDATE bulk_jobs SET payload = JSON_SET(payload, '$.resolvedFolders', CAST(? AS JSON)) WHERE id = ?`, [
      JSON.stringify({ folderMap, topFolderId: copyTop }),
      id,
    ])
    held = await guard.heldFolderIds(p)
    for (const f of [top, child, copyTop, copyChild]) assert.ok(held.has(f), 'folderMap keys and values after the plan')
    assert.ok(!held.has(grandchild), 'after the plan only the resolved folders count')
  })

  it("a transfer holds its destination in the target project", async () => {
    const source = await newProject('src')
    const target = await newProject('tgt')
    const dest = await folder(target, 'Landing')
    await job({ projectId: source, jobType: 'bulk_cases', payload: { action: 'copy', caseIds: ['x'], folderId: dest, targetProjectId: target } })
    assert.ok((await guard.heldFolderIds(target)).has(dest))
    await assert.rejects(cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: target, folderId: dest }), { code: 'JOB_IN_PROGRESS' })
  })

  it('import_run holds folderIdByPath values and createdFolderIds', async () => {
    const p = await newProject('import')
    const [byPath, created] = [await folder(p, 'Existing'), await folder(p, 'Created')]
    await job({
      projectId: p,
      jobType: 'import_run',
      payload: { importId: `imp-${stamp}`, totalRows: 1, estimatedBatches: 1 },
      progress: { folderIdByPath: { Existing: byPath }, createdFolderIds: [created] },
      status: 'queued',
    })
    const held = await guard.heldFolderIds(p)
    assert.ok(held.has(byPath))
    assert.ok(held.has(created))
  })

  it("import_rollback holds its folders, but not against its own calls", async () => {
    const p = await newProject('rollback')
    const created = await folder(p, 'Imported')
    const id = await job({
      projectId: p,
      jobType: 'import_rollback',
      payload: { importId: `imp-rb-${stamp}`, scope: 'cases_and_folders', createdCaseIds: [], createdFolderIds: [created] },
    })
    assert.ok((await guard.heldFolderIds(p)).has(created))
    assert.ok(!(await guard.heldFolderIds(p, { exceptJobId: id })).has(created))
    await assert.rejects(cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: created }), { code: 'JOB_IN_PROGRESS' })
    const result = await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: created, exceptJobId: id })
    assert.equal(result.recycledFolderCount, 1)
  })

  it('a finished job holds nothing, and the folder actions work again', async () => {
    const p = await newProject('finished')
    const parent = await folder(p, 'Parent')
    const held = await folder(p, 'Held', parent)
    const id = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'recycle', scope: { folderId: held } } })

    await assert.rejects(cases.updateFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, patch: { name: 'Renamed' } }), {
      code: 'JOB_IN_PROGRESS',
      message: guard.JOB_IN_PROGRESS_MESSAGE,
    })
    await assert.rejects(cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: parent }), { code: 'JOB_IN_PROGRESS' })
    // Renaming the parent acts on the parent alone.
    await cases.updateFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: parent, patch: { name: 'Parent 2' } })

    await finish(id)
    assert.equal((await guard.heldFolderIds(p)).size, 0)
    await cases.updateFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, patch: { name: 'Renamed' } })
    const recycled = await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: parent })
    assert.equal(recycled.recycledFolderCount, 2)
  })

  it('BUG-229: a rollback waits for its import, and one rollback of an import at a time', async () => {
    const p = await newProject('rb-guard')
    const importId = `imp-guard-${stamp}`
    const run = await job({ projectId: p, jobType: 'import_run', payload: { importId, totalRows: 1, estimatedBatches: 1 }, status: 'queued' })
    await assert.rejects(guard.assertImportRollbackAllowed(p, importId), { code: 'JOB_IN_PROGRESS', message: guard.IMPORT_RUNNING_MESSAGE })
    await finish(run)
    await guard.assertImportRollbackAllowed(p, importId)
    const rollback = await job({ projectId: p, jobType: 'import_rollback', payload: { importId, scope: 'cases', createdCaseIds: [], createdFolderIds: [] } })
    await assert.rejects(guard.assertImportRollbackAllowed(p, importId), { code: 'JOB_IN_PROGRESS', message: guard.IMPORT_ROLLING_BACK_MESSAGE })
    await guard.assertImportRollbackAllowed(p, `another-${stamp}`)
    await finish(rollback)
    await guard.assertImportRollbackAllowed(p, importId)
  })

  it('BUG-230: a second import into a project is refused while one runs; a finished one blocks nothing', async () => {
    const sessions = await import('./ImportSessionService')
    const p = await newProject('one-import')
    const mine = await sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId: p, expectedBatchCount: 1 })
    const other = await job({ projectId: p, jobType: 'import_run', payload: { importId: `other-${stamp}`, totalRows: 1, estimatedBatches: 1 }, status: 'queued' })
    await assert.rejects(sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId: p, expectedBatchCount: 1 }), {
      code: 'JOB_IN_PROGRESS',
      message: guard.ANOTHER_IMPORT_MESSAGE,
    })
    await assert.rejects(
      sessions.applyImportBatch({ actorId: SEED_ADMIN_ID, projectId: p, importId: mine.importId, batchIndex: 0, rows: [{ title: 'Blocked' }] }),
      { code: 'JOB_IN_PROGRESS' },
    )
    // The import's own job doesn't block its own session (the job route compares by importId).
    await guard.assertNoOtherActiveImport(p, `other-${stamp}`)
    await assert.rejects(guard.assertNoOtherActiveImport(p, mine.importId), { code: 'JOB_IN_PROGRESS' })
    // Another project is unaffected.
    const q = await newProject('other-project')
    await sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId: q, expectedBatchCount: 1 })

    await pool!.query(`UPDATE bulk_jobs SET status = 'failed', finished_at = NOW() WHERE id = ?`, [other])
    await sessions.createImportSession({ actorId: SEED_ADMIN_ID, projectId: p, expectedBatchCount: 1 })
    const batch = await sessions.applyImportBatch({ actorId: SEED_ADMIN_ID, projectId: p, importId: mine.importId, batchIndex: 0, rows: [{ title: 'Now allowed' }] })
    assert.equal(batch.created, 1)
  })

  it('a folder is not moved or created under a folder a move job still holds; both work after', async () => {
    const p = await newProject('under-moving')
    const target = await newProject('under-moving-tgt')
    const moving = await folder(p, 'Moving')
    const other = await folder(p, 'Other')
    const id = await job({
      projectId: p,
      jobType: 'bulk_cases',
      payload: { action: 'move', scope: { folderId: moving }, withFolders: true, targetProjectId: target, folderId: null },
    })
    await assert.rejects(cases.updateFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: other, patch: { parentId: moving } }), {
      code: 'JOB_IN_PROGRESS',
    })
    await assert.rejects(cases.createFolder({ actorId: SEED_ADMIN_ID, projectId: p, name: 'New child', parentId: moving }), { code: 'JOB_IN_PROGRESS' })
    // The job's own calls pass (an import job creating its nested folders uses this).
    const own = await cases.createFolder({ actorId: SEED_ADMIN_ID, projectId: p, name: 'Own child', parentId: moving, exceptJobId: id })
    assert.ok(own.id)
    // Another parent is unaffected while the job runs.
    await cases.createFolder({ actorId: SEED_ADMIN_ID, projectId: p, name: 'Elsewhere', parentId: other })

    await finish(id)
    await cases.updateFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: other, patch: { parentId: moving } })
    const created = await cases.createFolder({ actorId: SEED_ADMIN_ID, projectId: p, name: 'New child', parentId: moving })
    assert.ok(created.id)
  })

  it('purge refuses a recycled folder whose subtree a job holds', async () => {
    const p = await newProject('purge')
    const top = await folder(p, 'Top')
    const child = await folder(p, 'Child', top)
    await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: top })
    const id = await job({
      projectId: p,
      jobType: 'import_rollback',
      payload: { importId: `imp-pg-${stamp}`, scope: 'cases_and_folders', createdCaseIds: [], createdFolderIds: [child] },
    })
    await assert.rejects(cases.purgeFolderNow(SEED_ADMIN_ID, p, top), { code: 'JOB_IN_PROGRESS' })
    await finish(id)
    const purged = await cases.purgeFolderNow(SEED_ADMIN_ID, p, top)
    assert.equal(purged.purgedCount, 2)
  })
  describe('adding to a run checks what it reads once (BUG-260)', () => {
    const read = (projectId: string, over: Partial<Parameters<typeof guard.assertNoJobOnReadScopes>[0]> = {}) =>
      guard.assertNoJobOnReadScopes({ projectId, projectWide: false, folderIds: [], folderTrees: [], caseIds: [], ...over })

    it('nothing held: everything allowed', async () => {
      const p = await newProject('read-free')
      const f = await folder(p, 'Free')
      const c = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: f, title: 'Free case' })
      await read(p, { projectWide: true, folderIds: [f], folderTrees: [f], caseIds: [c.id] })
    })

    it('a project-wide read is refused while a folder is held, and allowed once the job finishes', async () => {
      const p = await newProject('read-project')
      const held = await folder(p, 'Held')
      const free = await folder(p, 'Free')
      const id = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: held }, folderId: null } })
      await assert.rejects(read(p, { projectWide: true }), { code: 'JOB_IN_PROGRESS' })
      // A folder outside the held one still reads.
      await read(p, { folderIds: [free], folderTrees: [free] })
      await finish(id)
      await read(p, { projectWide: true })
    })

    it('a 200-scope selection whose last scope is under a held folder is refused', async () => {
      const p = await newProject('read-200')
      const top = await folder(p, 'Top')
      const heldChild = await folder(p, 'Held child', top)
      const free = await folder(p, 'Free')
      await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: heldChild }, folderId: null } })
      const trees = [...Array.from({ length: 199 }, () => free), top]
      await assert.rejects(read(p, { folderTrees: trees }), { code: 'JOB_IN_PROGRESS' })
      // The parent alone, without subfolders, isn't held.
      await read(p, { folderIds: [top] })
    })

    it('a picked case in a held folder is refused', async () => {
      const p = await newProject('read-ids')
      const held = await folder(p, 'Held')
      const free = await folder(p, 'Free')
      const inHeld = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'In held' })
      const inFree = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: free, title: 'In free' })
      const unfiled = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: null, title: 'Unfiled' })
      await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: held }, folderId: null } })
      await assert.rejects(read(p, { caseIds: [inFree.id, inHeld.id] }), { code: 'JOB_IN_PROGRESS' })
      await read(p, { caseIds: [inFree.id, unfiled.id] })
    })
  })
  describe('single-case writes respect held folders (BUG-264)', () => {
    it("create, file, move and restore into or out of a held folder wait; the job's own writes and content edits pass", async () => {
      const p = await newProject('case-writes')
      const target = await newProject('case-writes-tgt')
      const held = await folder(p, 'Held')
      const free = await folder(p, 'Free')
      const heldInTarget = await folder(target, 'Held in target')
      const inHeld = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'Already in held' })
      const inFree = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: free, title: 'In free' })
      const toRestore = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'Recycled from held' })
      await cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: toRestore.id })
      const child = await folder(p, 'Recycled child', held)
      await cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: child })

      const id = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: held }, folderId: null } })
      const targetJob = await job({ projectId: target, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: heldInTarget }, folderId: null } })
      const refused = { code: 'JOB_IN_PROGRESS' }

      await assert.rejects(cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'New in held' }), refused)
      const own = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'The job writes', exceptJobId: id })
      assert.ok(own.id)
      await assert.rejects(cases.updateCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: inFree.id, patch: { folderId: held } }), refused)
      await assert.rejects(cases.updateCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: inHeld.id, patch: { folderId: free } }), refused)
      const edited = await cases.updateCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: inHeld.id, patch: { title: 'Renamed in held' } })
      assert.equal(edited.title, 'Renamed in held')
      await assert.rejects(
        cases.moveCaseToProject({ actorId: SEED_ADMIN_ID, sourceProjectId: p, targetProjectId: target, caseId: inFree.id, folderId: heldInTarget }),
        refused,
      )
      await assert.rejects(cases.restoreCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: toRestore.id }), refused)
      await assert.rejects(cases.restoreFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: child }), refused)
      const imported = await cases.importCases({
        actorId: SEED_ADMIN_ID,
        projectId: p,
        rows: [{ title: `Import into held ${stamp}`, folder: 'Held' }, { title: `Import unfiled ${stamp}` }],
      })
      assert.equal(imported.created, 1)
      assert.deepEqual(
        imported.errors.map((e) => e.message),
        ['Folder "Held" is still being filled by a background job. Try again when it finishes.'],
      )

      await finish(id)
      await finish(targetJob)
      await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'New in held, after' })
      await cases.updateCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: inFree.id, patch: { folderId: held } })
      await cases.updateCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: inHeld.id, patch: { folderId: free } })
      await cases.restoreCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: toRestore.id })
      await cases.restoreFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: child })
      await cases.moveCaseToProject({ actorId: SEED_ADMIN_ID, sourceProjectId: p, targetProjectId: target, caseId: inFree.id, folderId: heldInTarget })
      const after = await cases.importCases({ actorId: SEED_ADMIN_ID, projectId: p, rows: [{ title: `Import into held after ${stamp}`, folder: 'Held' }] })
      assert.equal(after.created, 1)
      assert.deepEqual(after.errors, [])
    })

    it('a script import answers JOB_IN_PROGRESS per item for a held folder, and the rest of the batch is written (BUG-269)', async () => {
      const { importCasesBulk } = await import('./ImportBulkService')
      const p = await newProject('bulk-import')
      const free = await folder(p, 'Free')
      const held = await folder(p, 'Held')
      const item = (externalId: string, title: string, folderId: string | null) => ({ externalSource: 'spec', externalId, title, folderId })
      const first = await importCasesBulk({ actorId: SEED_ADMIN_ID, projectId: p, items: [item(`existing-${stamp}`, 'Existing', free)] })
      assert.equal(first.created, 1)

      const id = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: held }, folderId: null } })
      const batch = [item(`new-held-${stamp}`, 'New in held', held), item(`unfiled-${stamp}`, 'Unfiled', null), item(`existing-${stamp}`, 'Existing', held)]
      const refused = await importCasesBulk({ actorId: SEED_ADMIN_ID, projectId: p, items: batch })
      assert.deepEqual(
        refused.items.map((r) => [r.status, r.code, r.message]),
        [
          ['error', 'JOB_IN_PROGRESS', guard.JOB_IN_PROGRESS_MESSAGE],
          ['created', undefined, undefined],
          ['error', 'JOB_IN_PROGRESS', guard.JOB_IN_PROGRESS_MESSAGE],
        ],
      )
      assert.equal(refused.errors, 2)
      assert.equal(await cases.findCaseByExternalRef(p, { externalSource: 'spec', externalId: `new-held-${stamp}` }), null)

      await finish(id)
      const resent = await importCasesBulk({ actorId: SEED_ADMIN_ID, projectId: p, items: batch })
      // A found external ID is always an update (`existing` is only a concurrent create's outcome).
      assert.deepEqual(resent.items.map((r) => r.status), ['created', 'updated', 'updated'])
    })
  })
  describe('bulk writes respect held folders (BUG-283)', () => {
    it("picked cases in a held folder, recycled ones too, are refused; a free folder's case passes", async () => {
      const p = await newProject('bulk-writes')
      const held = await folder(p, 'Held')
      const free = await folder(p, 'Free')
      const inHeld = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'In held' })
      const inFree = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: free, title: 'In free' })
      const recycled = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'Recycled from held' })
      await cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: recycled.id })
      const id = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: held }, folderId: null } })
      const refused = { code: 'JOB_IN_PROGRESS' }
      const write = (over: Partial<Parameters<typeof guard.assertNoJobOnReadScopes>[0]>) =>
        guard.assertNoJobOnReadScopes({ projectId: p, projectWide: false, folderIds: [], folderTrees: [], caseIds: [], ...over })

      // recycle, move, copy by ids; restore_recycled by ids (the recycled case's folder counts); the whole Recycle Bin.
      await assert.rejects(write({ caseIds: [inHeld.id] }), refused)
      await assert.rejects(write({ caseIds: [recycled.id] }), refused)
      await assert.rejects(write({ projectWide: true }), refused)
      await assert.rejects(write({ caseIds: [inFree.id], folderIds: [held] }), refused)
      await write({ caseIds: [inFree.id], folderIds: [free] })
      // F1 fix-up: a folder scope { folderId: P } covers P's subtree, so the route passes folderTrees: [P].
      const parent = await folder(p, 'Parent')
      const child = await folder(p, 'Held child', parent)
      const parentFree = await folder(p, 'Parent with free child')
      await folder(p, 'Free child', parentFree)
      const childJob = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: child }, folderId: null } })
      await assert.rejects(write({ folderTrees: [parent] }), refused)
      await write({ folderTrees: [parentFree] })
      await finish(childJob)

      await finish(id)
      await write({ caseIds: [inHeld.id, recycled.id], projectWide: true })
    })

    it('a single Delete and an import rollback respect held folders', async () => {
      const p = await newProject('single-delete')
      const refused = { code: 'JOB_IN_PROGRESS' }
      const recycledAt = async (caseId: string) => {
        const [rows] = await pool!.query('SELECT recycled_at FROM test_cases WHERE id = ?', [caseId])
        return (rows as Array<{ recycled_at: Date | null }>)[0]!.recycled_at
      }

      // A single Delete in a held folder is refused; Unfiled and a free folder's case are recycled.
      const held = await folder(p, 'Held')
      const free = await folder(p, 'Free')
      const inHeld = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: held, title: 'In held' })
      const inFree = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: free, title: 'In free' })
      const unfiled = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: null, title: 'Unfiled' })
      const holder = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: held }, folderId: null } })
      await assert.rejects(cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: inHeld.id }), refused)
      assert.equal(await recycledAt(inHeld.id), null)
      await cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: inFree.id })
      await cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: unfiled.id })

      // The rollback job's own folder R: an imported case in a run (no result) goes through recycleCase.
      const r = await folder(p, 'Imported')
      const inRun = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: r, title: 'Imported, in a run' })
      const inRun2 = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: r, title: 'Imported, in a run 2' })
      const runs = await import('./TestRunService')
      // Before the rollback row exists: adding cases to a run reads their folders (BUG-260).
      await runs.createRun({ projectId: p, createdBy: SEED_ADMIN_ID, name: 'Spec rollback run', caseIds: [inRun.id, inRun2.id] })
      const rollback = await job({
        projectId: p,
        jobType: 'import_rollback',
        payload: { importId: `imp-sd-${stamp}`, scope: 'cases_and_folders', createdCaseIds: [inRun.id], createdFolderIds: [r] },
      })
      const own = await cases.recycleImportedCases({ actorId: SEED_ADMIN_ID, projectId: p, caseIds: [inRun.id], exceptJobId: rollback })
      assert.equal(own.recycledCaseCount, 1)
      await assert.rejects(cases.recycleImportedCases({ actorId: SEED_ADMIN_ID, projectId: p, caseIds: [inRun2.id] }), refused)

      // A case in no run, in a pre-existing folder E another job holds: refused before anything is written.
      const e = await folder(p, 'Existing')
      const inE = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: p, folderId: e, title: 'Imported into existing' })
      const otherHolder = await job({ projectId: p, jobType: 'bulk_cases', payload: { action: 'move', scope: { folderId: e }, folderId: null } })
      await assert.rejects(
        cases.recycleImportedCases({ actorId: SEED_ADMIN_ID, projectId: p, caseIds: [inE.id], exceptJobId: rollback }),
        refused,
      )
      assert.equal(await recycledAt(inE.id), null)

      await finish(holder)
      await finish(otherHolder)
      await finish(rollback)
      await cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: inHeld.id })
      assert.equal((await cases.recycleImportedCases({ actorId: SEED_ADMIN_ID, projectId: p, caseIds: [inRun2.id] })).recycledCaseCount, 1)
      assert.equal(
        (await cases.recycleImportedCases({ actorId: SEED_ADMIN_ID, projectId: p, caseIds: [inE.id], exceptJobId: rollback })).recycledCaseCount,
        1,
      )
    })
  })
})
