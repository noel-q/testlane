/**
 * BUG-228: a folder moved to another project leaves the source with its last chunk. Until
 * then the source keeps the folder and its unmoved cases; the target shows no new folder.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/folder-move-last.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('a folder move takes the folders across with its last chunk (BUG-228)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let jobs: typeof import('./BulkJobService')
  let createProject: typeof import('./ProjectService').createProject
  const jobIds: string[] = []
  const stamp = Date.now().toString(36)

  before(async () => {
    cases = await import('./TestCaseService')
    jobs = await import('./BulkJobService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  async function q<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await pool!.query(query, params)
    return rows as T[]
  }
  const n = async (query: string, params: unknown[] = []) => Number(Object.values((await q(query, params))[0]!)[0])

  async function newProject(tag: string): Promise<{ id: string; name: string }> {
    const slug = `spec-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    const project = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })
    return { id: project.id, name: project.name }
  }

  async function folder(projectId: string, name: string, parentId: string | null = null): Promise<string> {
    const id = createId()
    await q('INSERT INTO folders (id, project_id, parent_id, name) VALUES (?, ?, ?, ?)', [id, projectId, parentId, name])
    return id
  }

  let nextRef = 1
  async function addCases(projectId: string, folderId: string, count: number, archived = false): Promise<void> {
    for (let start = 0; start < count; start += 500) {
      const rows = []
      for (let i = start; i < Math.min(count, start + 500); i += 1) {
        const ref = nextRef++
        rows.push([createId(), `TC-${ref}`, projectId, `Case ${ref}`, folderId, ref, archived ? 1 : 0])
      }
      await q('INSERT INTO test_cases (id, case_ref, project_id, title, folder_id, position, is_archived) VALUES ?', [rows])
    }
  }

  /** A source folder with a subfolder: 1,500 + 1,000 live cases and one archived case. */
  async function setup(tag: string, live = [1500, 1000]) {
    const source = await newProject(`${tag}-src`)
    const target = await newProject(`${tag}-tgt`)
    const top = await folder(source.id, 'Moving')
    const child = await folder(source.id, 'Child', top)
    await addCases(source.id, top, live[0]!)
    await addCases(source.id, child, live[1]!)
    await addCases(source.id, top, 1, true)
    return { source, target, top, child }
  }

  const crossFiled = (projectIds: string[]) =>
    n(
      'SELECT COUNT(*) FROM test_cases c JOIN folders f ON f.id = c.folder_id WHERE c.project_id IN (?) AND f.project_id <> c.project_id',
      [projectIds],
    )

  /** Move the folder, stopping after the first chunk (the second chunk's transaction throws). */
  async function moveAndStop(s: Awaited<ReturnType<typeof setup>>) {
    let plan: import('./TestCaseService').CaseTransferResume | undefined
    let committed: import('./TestCaseService').TransferChunkProgress | undefined
    let calls = 0
    await assert.rejects(
      cases.moveCasesToProject({
        actorId: SEED_ADMIN_ID,
        projectId: s.source.id,
        targetProjectId: s.target.id,
        targetFolderId: null,
        scope: { folderId: s.top },
        withFolders: true,
        onPlanCommitted: async (_tx, p) => {
          plan = p
        },
        onChunkCommitted: async (_tx, progress) => {
          calls += 1
          if (calls === 2) throw new Error('stop after chunk 1')
          committed = progress
        },
      }),
      { code: 'TRANSACTION_FAILED' },
    )
    return { plan: plan!, committed: committed! }
  }

  it('mid-run: the folder stays in the source with its unmoved cases; the target shows no new folder', async () => {
    const s = await setup('mid')
    const { plan, committed } = await moveAndStop(s)
    assert.equal(committed.changed, 1000)
    assert.deepEqual(plan.folders?.folderMap, { [s.top]: s.top, [s.child]: s.child })
    assert.equal(await n('SELECT COUNT(*) FROM folders WHERE project_id = ? AND id IN (?)', [s.source.id, [s.top, s.child]]), 2)
    assert.equal(await n('SELECT COUNT(*) FROM folders WHERE project_id = ?', [s.target.id]), 0, 'no folder in the target')
    assert.equal(await n('SELECT COUNT(*) FROM test_cases WHERE project_id = ? AND folder_id IN (?)', [s.source.id, [s.top, s.child]]), 1501)
    assert.equal(await n('SELECT COUNT(*) FROM test_cases WHERE project_id = ?', [s.target.id]), 1000)
    assert.equal(
      await n('SELECT COUNT(*) FROM test_cases c JOIN folders f ON f.id = c.folder_id WHERE c.project_id = ? AND f.project_id = ?', [s.target.id, s.target.id]),
      0,
      'moved cases sit under no target folder',
    )
    assert.equal(await n('SELECT COUNT(*) FROM test_cases WHERE project_id = ? AND folder_id IS NULL', [s.source.id]), 0, 'nothing unfiled in the source')

    // A case filed into the moving folder after the plan, then the resume.
    await addCases(s.source.id, s.child, 1)
    const result = await cases.moveCasesToProject({
      actorId: SEED_ADMIN_ID,
      projectId: s.source.id,
      targetProjectId: s.target.id,
      targetFolderId: null,
      scope: { folderId: s.top },
      withFolders: true,
      resume: { candidateIds: plan.candidateIds, skipped: plan.skipped, progress: committed, folders: plan.folders },
    })
    assert.equal(result.count, 2500)
    assert.equal(result.transfer.unfiledLeftBehind, 2, 'the archived case and the late-filed one')
    assert.equal(await n('SELECT COUNT(*) FROM folders WHERE project_id = ? AND id IN (?)', [s.target.id, [s.top, s.child]]), 2)
    assert.equal(
      await n('SELECT COUNT(*) FROM test_cases c JOIN folders f ON f.id = c.folder_id WHERE c.project_id = ? AND f.project_id = ?', [s.target.id, s.target.id]),
      2500,
    )
    assert.equal(await n('SELECT COUNT(*) FROM test_cases WHERE project_id = ? AND folder_id IS NULL', [s.source.id]), 2)
    assert.equal(await crossFiled([s.source.id, s.target.id]), 0)
    const late = await q<{ reason: string }>(
      `SELECT JSON_UNQUOTE(JSON_EXTRACT(new_value, '$.reason')) reason FROM audit_log WHERE project_id = ? AND action = 'case.bulk_unfiled'`,
      [s.source.id],
    )
    assert.deepEqual(late.map((r) => r.reason), ['late_filed'])
    assert.equal(await n(`SELECT COUNT(*) FROM audit_log WHERE project_id = ? AND action = 'folder.moved_in'`, [s.target.id]), 1)
  })

  it('a final failure leaves the folder in the source and the moved cases Unfiled in the target', async () => {
    const s = await setup('fail')
    const { plan, committed } = await moveAndStop(s)
    const jobId = createId()
    jobIds.push(jobId)
    await q(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, progress_payload, status, ready, attempts, finished_at)
       VALUES (?, ?, ?, 'bulk_cases', ?, ?, 'failed', 1, 3, NOW())`,
      [
        jobId,
        s.source.id,
        SEED_ADMIN_ID,
        JSON.stringify({
          action: 'move',
          scope: { folderId: s.top },
          withFolders: true,
          folderId: null,
          targetProjectId: s.target.id,
          resolvedCaseIds: plan.candidateIds,
          resolvedSkipped: plan.skipped,
          resolvedFolders: plan.folders,
        }),
        JSON.stringify({ chunk: committed }),
      ],
    )
    await jobs.repairFailedCaseMovesOf([jobId])
    assert.equal(await n('SELECT COUNT(*) FROM folders WHERE project_id = ? AND id IN (?)', [s.source.id, [s.top, s.child]]), 2)
    assert.equal(await n('SELECT COUNT(*) FROM test_cases WHERE project_id = ? AND folder_id IS NULL', [s.target.id]), 1000)
    assert.equal(await n('SELECT COUNT(*) FROM test_cases WHERE project_id = ? AND folder_id IN (?)', [s.source.id, [s.top, s.child]]), 1501)
    assert.equal(await crossFiled([s.source.id, s.target.id]), 0)
    const [job] = await q<{ message: string }>(`SELECT JSON_UNQUOTE(JSON_EXTRACT(progress_payload, '$.message')) message FROM bulk_jobs WHERE id = ?`, [jobId])
    assert.equal(job!.message, `Move stopped after 1000 test cases; they are in No folder in ${s.target.name}`)
    const audit = await q<{ reason: string; count: number }>(
      `SELECT JSON_UNQUOTE(JSON_EXTRACT(new_value, '$.reason')) reason, JSON_EXTRACT(new_value, '$.count') count FROM audit_log WHERE project_id = ? AND action = 'case.bulk_unfiled'`,
      [s.target.id],
    )
    assert.deepEqual(audit.map((r) => [r.reason, Number(r.count)]), [['move_failed', 1000]])
  })

  it('an inline move takes folder and cases together; an inline failure leaves everything in the source', async () => {
    const ok = await setup('inline', [5, 3])
    const result = await cases.moveCasesToProject({
      actorId: SEED_ADMIN_ID,
      projectId: ok.source.id,
      targetProjectId: ok.target.id,
      targetFolderId: null,
      scope: { folderId: ok.top },
      withFolders: true,
      inline: true,
    })
    assert.equal(result.count, 8)
    assert.equal(await n('SELECT COUNT(*) FROM folders WHERE project_id = ?', [ok.target.id]), 2)
    assert.equal(await crossFiled([ok.source.id, ok.target.id]), 0)

    const bad = await setup('inline-fail', [5, 3])
    await assert.rejects(
      cases.moveCasesToProject({
        actorId: SEED_ADMIN_ID,
        projectId: bad.source.id,
        targetProjectId: bad.target.id,
        targetFolderId: null,
        scope: { folderId: bad.top },
        withFolders: true,
        inline: true,
        onChunkCommitted: async () => {
          throw new Error('boom')
        },
      }),
      { code: 'TRANSACTION_FAILED' },
    )
    assert.equal(await n('SELECT COUNT(*) FROM folders WHERE project_id = ?', [bad.source.id]), 2)
    assert.equal(await n('SELECT COUNT(*) FROM test_cases WHERE project_id = ? AND folder_id IN (?)', [bad.source.id, [bad.top, bad.child]]), 9)
    assert.equal(await n('SELECT COUNT(*) FROM test_cases WHERE project_id = ?', [bad.target.id]), 0)
  })

  it('an empty folder moves on its own', async () => {
    const s = await setup('empty', [0, 0])
    const result = await cases.moveCasesToProject({
      actorId: SEED_ADMIN_ID,
      projectId: s.source.id,
      targetProjectId: s.target.id,
      targetFolderId: null,
      scope: { folderId: s.top },
      withFolders: true,
      inline: true,
    })
    assert.equal(result.count, 0)
    assert.equal(result.transfer.unfiledLeftBehind, 1, 'the archived case stays behind, Unfiled')
    assert.equal(await n('SELECT COUNT(*) FROM folders WHERE project_id = ?', [s.target.id]), 2)
  })

  it('a job planned by the old code (folders already in the target) finishes without moving them again', async () => {
    const s = await setup('legacy')
    const { plan, committed } = await moveAndStop(s)
    // The old plan transaction moved the subtree first.
    await q('UPDATE folders SET project_id = ? WHERE id IN (?)', [s.target.id, [s.top, s.child]])
    assert.equal(await cases.transferFoldersAlreadyMoved(plan.folders!, s.target.id), true)
    const result = await cases.moveCasesToProject({
      actorId: SEED_ADMIN_ID,
      projectId: s.source.id,
      targetProjectId: s.target.id,
      targetFolderId: null,
      scope: { folderId: s.top },
      withFolders: true,
      resume: { candidateIds: plan.candidateIds, skipped: plan.skipped, progress: committed, folders: plan.folders },
    })
    assert.equal(result.count, 2500)
    assert.equal(await n(`SELECT COUNT(*) FROM audit_log WHERE project_id = ? AND action = 'folder.moved_in'`, [s.target.id]), 0, 'no second folder move')
    assert.equal(
      await n('SELECT COUNT(*) FROM test_cases c JOIN folders f ON f.id = c.folder_id WHERE c.project_id = ? AND f.project_id = ?', [s.target.id, s.target.id]),
      2500,
    )
    // The archived case, left in a folder now in the target, is unfiled by the old late-filing pass.
    assert.equal(await crossFiled([s.source.id, s.target.id]), 0)
  })
})
