/**
 * WI-102 (task-02): the shared project delete engine in both modes. `any` (a Super Admin's
 * delete job) on a project with cases, steps, a folder tree, a plan, a run with results, a
 * comment, a custom-field value and an S3 attachment, run with a tiny pass budget so it takes
 * several passes; then no row of the project is left in any table with a `project_id`, and
 * the object is gone. `import` (WI-91) through its unchanged entry point gives the same
 * result and its usual summary row. Writes data and objects, so it runs only on a disposable
 * database (src/testing/disposable-db.ts) with S3 configured (the lane's own bucket).
 * BUG-306: a copy or move into a project counts as a job on it, for archive and delete
 * (needs no S3).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/project-delete-engine.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { isS3Configured } from '../src/storage/s3-config'
import { createId } from '../src/utils/id'

const skipDb = skipUnlessDisposable()
const skip = skipDb || (isS3Configured() ? false : 'S3 is not configured')
const pool: mysql.Pool | undefined = skipDb ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

describe('project delete engine: any and import modes (WI-102, WI-91)', { skip }, () => {
  let engine: typeof import('./ProjectDeleteEngine')
  let importDelete: typeof import('./ProjectImportDeleteService')
  let s3: typeof import('../src/storage/s3-client')
  const stamp = Date.now().toString(36)
  const fieldIds: string[] = []

  before(async () => {
    engine = await import('./ProjectDeleteEngine')
    importDelete = await import('./ProjectImportDeleteService')
    s3 = await import('../src/storage/s3-client')
  })

  after(async () => {
    if (fieldIds.length > 0) await pool!.query('DELETE FROM custom_field_definitions WHERE id IN (?)', [fieldIds])
  })

  /** A project with one of everything a delete must remove; returns its id and attachment key. */
  async function fullProject(tag: string, external: boolean): Promise<{ projectId: string; s3Key: string }> {
    const { createProject } = await import('./ProjectService')
    const cases = await import('./TestCaseService')
    const { createPlan } = await import('./TestPlanService')
    const { createRun } = await import('./TestRunService')
    const { updateCaseResult } = await import('./ExecutionService')
    const { addRunCaseComment } = await import('./RunCommentService')
    const fields = await import('./CustomFieldService')
    const { createAttachment } = await import('./AttachmentService')
    const slug = `spec-del-${tag}-${stamp}`
    const project = await createProject({
      actorId: SEED_ADMIN_ID,
      orgId: SEED_ORG_ID,
      slug,
      name: slug,
      ...(external ? { externalSource: 'spec', externalId: slug } : {}),
    })
    const projectId = project.id
    const actorId = SEED_ADMIN_ID
    const parent = await cases.createFolder({ actorId, projectId, name: 'Parent' })
    const child = await cases.createFolder({ actorId, projectId, name: 'Child', parentId: parent.id })
    const field = await fields.createFieldDefinition({ actorId, name: `Spec field ${tag} ${stamp}`, type: 'Text', projectIds: [projectId] })
    fieldIds.push(field.id)
    const caseIds: string[] = []
    for (let i = 1; i <= 3; i++) {
      const c = await cases.createCase({
        actorId,
        projectId,
        folderId: i === 3 ? child.id : parent.id,
        title: `Case ${i}`,
        steps: [{ action: `Do ${i}`, expectedResult: `See ${i}` }],
      })
      caseIds.push(c.id)
    }
    await fields.setFieldValuesForCase({ actorId, projectId, caseId: caseIds[0]!, values: { [field.id]: 'value' } })
    const plan = await createPlan({ actorId, projectId, title: 'Plan', caseIds })
    const run = await createRun({ projectId, testPlanId: plan.id, createdBy: actorId, name: 'Run' })
    const [runCases] = (await pool!.query('SELECT id FROM test_run_cases WHERE test_run_id = ? ORDER BY id', [run.id])) as unknown as [
      Array<{ id: string }>,
    ]
    await updateCaseResult({ projectId, testRunId: run.id, testRunCaseId: runCases[0]!.id, actorId, status: 'pass' })
    await updateCaseResult({ projectId, testRunId: run.id, testRunCaseId: runCases[1]!.id, actorId, status: 'fail', comment: 'broken' })
    await addRunCaseComment({ projectId, testRunId: run.id, testRunCaseId: runCases[1]!.id, actorId, content: 'A comment' })
    await createAttachment({
      actorId,
      projectId,
      entityType: 'test_case',
      entityId: caseIds[0]!,
      filename: 'spec.txt',
      contentType: 'text/plain',
      contentBase64: Buffer.from(`spec ${tag}`).toString('base64'),
    })
    const [[att]] = (await pool!.query('SELECT s3_key FROM attachments_metadata WHERE project_id = ?', [projectId])) as unknown as [
      Array<{ s3_key: string }>,
    ]
    return { projectId, s3Key: att!.s3_key }
  }

  /** Rows left for the project in every table with a `project_id` column. */
  async function leftovers(projectId: string): Promise<Record<string, number>> {
    const [tables] = (await pool!.query(
      `SELECT TABLE_NAME AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'project_id'`,
    )) as unknown as [Array<{ t: string }>]
    const left: Record<string, number> = {}
    for (const { t } of tables) {
      const [[row]] = (await pool!.query(`SELECT COUNT(*) AS n FROM \`${t}\` WHERE project_id = ?`, [projectId])) as unknown as [
        Array<{ n: number }>,
      ]
      if (Number(row!.n) > 0) left[t] = Number(row!.n)
    }
    const [[p]] = (await pool!.query('SELECT COUNT(*) AS n FROM projects WHERE id = ?', [projectId])) as unknown as [Array<{ n: number }>]
    if (Number(p!.n) > 0) left.projects = Number(p!.n)
    return left
  }

  async function objectExists(key: string): Promise<boolean> {
    try {
      await s3.headObject(key)
      return true
    } catch {
      return false
    }
  }

  it('any mode removes every row and object in several passes, and finish runs in phase D', async () => {
    const { projectId, s3Key } = await fullProject('any', false)
    assert.equal(await objectExists(s3Key), true)
    const [[project]] = (await pool!.query('SELECT * FROM projects WHERE id = ?', [projectId])) as unknown as [Array<Record<string, unknown>>]
    const { db } = await import('../src/index')
    const { projects } = await import('../schema')
    const { eq } = await import('drizzle-orm')
    const [row] = await db.select().from(projects).where(eq(projects.id, projectId))
    assert.ok(project && row)
    let resume = { s3Cursor: '', s3Done: false }
    let passes = 0
    let finished: { auditRowsDeletedInD: number; definitions: number } | null = null
    for (;;) {
      passes += 1
      assert.ok(passes < 200, 'the delete never finished')
      const result = await engine.runProjectDeletePass({
        mode: 'any',
        project: row!,
        deadlineMs: Date.now() + 1,
        pass: passes,
        resume,
        logTag: '[spec]',
        refuseUnderLock: (tx) => engine.assertNoRunningJobs(projectId, tx),
        finish: async (_tx, done) => {
          finished = { auditRowsDeletedInD: done.auditRowsDeletedInD, definitions: done.customFieldDefinitions.length }
        },
      })
      resume = { s3Cursor: result.meta.s3Cursor, s3Done: result.meta.s3Done }
      if (result.done) break
    }
    assert.ok(passes > 1, `expected several passes, got ${passes}`)
    assert.deepEqual(finished, { auditRowsDeletedInD: 0, definitions: 1 })
    assert.deepEqual(await leftovers(projectId), {})
    assert.equal(await objectExists(s3Key), false)
    console.log(`any mode: ${passes} passes, no rows left, object gone`)
  })

  /** Point the project's attachment rows at a bucket that doesn't exist: S3 then fails every object delete. */
  const MISSING_BUCKET = 'testlane-spec-missing-bucket'
  async function breakStorage(projectId: string): Promise<string | null> {
    const [[row]] = (await pool!.query('SELECT s3_bucket AS b FROM attachments_metadata WHERE project_id = ? LIMIT 1', [projectId])) as unknown as [
      Array<{ b: string | null }>,
    ]
    await pool!.query('UPDATE attachments_metadata SET s3_bucket = ? WHERE project_id = ?', [MISSING_BUCKET, projectId])
    return row?.b ?? null
  }

  async function anyPasses(projectId: string, untilDone: boolean, resume = { s3Cursor: '', s3Done: false }) {
    const { db } = await import('../src/index')
    const { projects } = await import('../schema')
    const { eq } = await import('drizzle-orm')
    const [row] = await db.select().from(projects).where(eq(projects.id, projectId))
    let passes = 0
    for (;;) {
      passes += 1
      assert.ok(passes < 200, 'the delete never finished')
      const result = await engine.runProjectDeletePass({
        mode: 'any',
        project: row!,
        deadlineMs: Date.now() + 1,
        pass: passes,
        resume,
        logTag: '[spec]',
        refuseUnderLock: (tx) => engine.assertNoRunningJobs(projectId, tx),
        finish: async () => {},
      })
      // As the job does: only a pass that returned moves the cursor on.
      resume = { s3Cursor: result.meta.s3Cursor, s3Done: result.meta.s3Done }
      if (result.done || !untilDone) return { result, resume, passes }
    }
  }

  it('any mode: a file that fails to delete fails the pass, keeps its row and the project; the retry finishes (WI-102 task-05)', async () => {
    const { projectId, s3Key } = await fullProject('anyfail', false)
    const bucket = await breakStorage(projectId)
    await assert.rejects(anyPasses(projectId, true), (err: unknown) => {
      assert.ok(err instanceof engine.StorageDeleteFailedError, String(err))
      assert.ok(!(err instanceof engine.ProjectDeleteError), 'a storage failure must not be a refusal')
      assert.match((err as Error).message, /^1 file couldn't be deleted from storage\.$/)
      return true
    })
    const [[att]] = (await pool!.query('SELECT COUNT(*) AS n FROM attachments_metadata WHERE project_id = ? AND s3_key = ?', [projectId, s3Key])) as unknown as [
      Array<{ n: number }>,
    ]
    assert.equal(Number(att!.n), 1, 'the failed file keeps its attachments_metadata row')
    const [[proj]] = (await pool!.query('SELECT COUNT(*) AS n FROM projects WHERE id = ?', [projectId])) as unknown as [Array<{ n: number }>]
    assert.equal(Number(proj!.n), 1, 'the project row remains')
    assert.equal(await objectExists(s3Key), true)
    // Phase B with storage still failing: the rows stay too (content may go, attachment rows don't).
    await assert.rejects(anyPasses(projectId, true, { s3Cursor: 'Z'.repeat(26), s3Done: true }), engine.StorageDeleteFailedError)
    const [[att2]] = (await pool!.query('SELECT COUNT(*) AS n FROM attachments_metadata WHERE project_id = ?', [projectId])) as unknown as [
      Array<{ n: number }>,
    ]
    assert.equal(Number(att2!.n), 1, 'phase B kept the attachment row')
    // Storage back: starting again (cursor from the last good pass, here the start) finishes and reaches the file.
    await pool!.query('UPDATE attachments_metadata SET s3_bucket = ? WHERE project_id = ?', [bucket, projectId])
    const done = await anyPasses(projectId, true)
    assert.equal(done.result.done, true)
    assert.deepEqual(await leftovers(projectId), {})
    assert.equal(await objectExists(s3Key), false)
    console.log('any mode with a failed file: pass threw, row and project kept; retry finished, no rows left, object gone')
  })

  it('import mode (WI-91) with the same failed file behaves as before: reported, and the delete finishes', async () => {
    const { projectId, s3Key } = await fullProject('impfail', true)
    const [[{ slug }]] = (await pool!.query('SELECT slug FROM projects WHERE id = ?', [projectId])) as unknown as [Array<{ slug: string }>]
    await breakStorage(projectId)
    let last: Awaited<ReturnType<typeof importDelete.deleteImportedProjectPass>>
    for (let calls = 1; ; calls++) {
      assert.ok(calls < 50)
      last = await importDelete.deleteImportedProjectPass({ actorId: SEED_ADMIN_ID, projectId, confirmSlug: slug })
      if (last.done) break
    }
    assert.equal(last!.done, true)
    if (last!.done) assert.ok(last.s3Failures > 0, 'failures are counted, as before')
    assert.deepEqual(await leftovers(projectId), {})
    // The file stayed in the real bucket, as WI-91 has always reported; tidy it up.
    assert.equal(await objectExists(s3Key), true)
    await s3.deleteObjects([s3Key])
    console.log(`import mode with a failed file: finished as before, s3Failures ${last!.done ? last.s3Failures : '-'}`)
  })

  it('import mode (WI-91) through deleteImportedProjectPass: same result and summary row', async () => {
    const { projectId, s3Key } = await fullProject('imp', true)
    const [[{ slug }]] = (await pool!.query('SELECT slug FROM projects WHERE id = ?', [projectId])) as unknown as [Array<{ slug: string }>]
    const before = process.env.IMPORT_DELETE_PASS_MS
    process.env.IMPORT_DELETE_PASS_MS = '1'
    let calls = 0
    let last: Awaited<ReturnType<typeof importDelete.deleteImportedProjectPass>>
    try {
      for (;;) {
        calls += 1
        assert.ok(calls < 200, 'the import delete never finished')
        last = await importDelete.deleteImportedProjectPass({ actorId: SEED_ADMIN_ID, projectId, confirmSlug: slug })
        if (last.done) break
        assert.deepEqual(Object.keys(last).sort(), ['done', 'elapsedMs', 'pass', 'projectId', 'remaining'])
      }
    } finally {
      if (before === undefined) delete process.env.IMPORT_DELETE_PASS_MS
      else process.env.IMPORT_DELETE_PASS_MS = before
    }
    assert.equal(last!.done, true)
    assert.deepEqual(Object.keys(last!).sort(), [
      'auditRowsDeleted',
      'counts',
      'customFieldDefinitions',
      'deleted',
      'done',
      'passes',
      'projectId',
      's3Failures',
      's3ObjectsDeleted',
      's3ObjectsRechecked',
    ])
    assert.deepEqual(await leftovers(projectId), {})
    assert.equal(await objectExists(s3Key), false)
    const [summaries] = (await pool!.query(
      `SELECT project_id AS projectId, actor_id AS actorId, metadata FROM audit_log WHERE action = 'project.import_deleted' AND entity_id = ?`,
      [projectId],
    )) as unknown as [Array<{ projectId: string | null; actorId: string; metadata: Record<string, unknown> }>]
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0]!.projectId, null)
    assert.equal(summaries[0]!.actorId, SEED_ADMIN_ID)
    assert.deepEqual(Object.keys(summaries[0]!.metadata).sort(), [
      'actors',
      'auditRowsDeleted',
      'counts',
      'customFieldDefinitions',
      'externalId',
      'externalSource',
      'name',
      'passes',
      's3FailedKeys',
      's3Failures',
      's3ObjectsDeleted',
      's3ObjectsRechecked',
      'slug',
    ])
    assert.equal(summaries[0]!.metadata.passes, last!.done ? last.passes : -1)
    console.log(`import mode: ${calls} calls, summary row written, no rows left, object gone`)
  })
})

describe('a copy or move into a project counts as a job on it (BUG-306)', { skip: skipDb }, () => {
  let engine: typeof import('./ProjectDeleteEngine')
  let archive: typeof import('./ProjectArchiveService')
  let projectDelete: typeof import('./ProjectDeleteService')
  const jobIds: string[] = []
  const stamp = Date.now().toString(36)

  before(async () => {
    engine = await import('./ProjectDeleteEngine')
    archive = await import('./ProjectArchiveService')
    projectDelete = await import('./ProjectDeleteService')
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
  })

  async function newProject(tag: string): Promise<{ id: string; slug: string }> {
    const { createProject } = await import('./ProjectService')
    const slug = `spec-amg-${tag}-${stamp}`
    const project = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })
    return { id: project.id, slug }
  }

  /** A queued job the drain never claims (`ready = 0`). */
  async function job(projectId: string, jobType: string, payload: Record<string, unknown>): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, attempts) VALUES (?, ?, ?, ?, ?, 'queued', 0, 0)`,
      [id, projectId, SEED_ADMIN_ID, jobType, JSON.stringify(payload)],
    )
    jobIds.push(id)
    return id
  }

  const status = async (projectId: string) => {
    const [[row]] = (await pool!.query('SELECT status FROM projects WHERE id = ?', [projectId])) as unknown as [Array<{ status: string }>]
    return row!.status
  }

  it('archive and delete refuse while a move into the project is queued, and archive works once it is done', async () => {
    const a = await newProject('src')
    const b = await newProject('dst')
    const c = await newProject('other')
    const move = await job(a.id, 'bulk_cases', { action: 'move', caseIds: ['x'], folderId: null, targetProjectId: b.id })

    assert.equal(await engine.countRunningJobs(b.id), 1, 'the move into B counts for B')
    assert.equal(await engine.countRunningJobs(a.id), 1, 'and still for A, where it runs')
    await assert.rejects(archive.archiveProject({ actorId: SEED_ADMIN_ID, projectId: b.id }), (err: unknown) => {
      assert.ok(err instanceof archive.ProjectArchiveError)
      assert.equal(err.code, 'PROJECT_HAS_RUNNING_JOBS')
      return true
    })
    assert.equal(await status(b.id), 'active', 'B stays active')

    // Delete start, on B archived behind the guard's back: refused the same way, B stays archived.
    await pool!.query(`UPDATE projects SET status = 'archived' WHERE id = ?`, [b.id])
    const flag = process.env.ALLOW_PROJECT_DELETE
    process.env.ALLOW_PROJECT_DELETE = 'true'
    try {
      await assert.rejects(projectDelete.startProjectDelete({ actorId: SEED_ADMIN_ID, projectId: b.id, confirmKey: b.slug }), (err: unknown) => {
        assert.ok(err instanceof engine.ProjectDeleteError)
        assert.equal(err.code, 'PROJECT_HAS_RUNNING_JOBS')
        return true
      })
    } finally {
      if (flag === undefined) delete process.env.ALLOW_PROJECT_DELETE
      else process.env.ALLOW_PROJECT_DELETE = flag
    }
    assert.equal(await status(b.id), 'archived', 'B was not marked deleting')

    // The delete job's own passes exclude only itself (it has no targetProjectId): the move still counts.
    const deleteJob = await job(b.id, 'project_delete', { projectId: b.id, name: b.slug, slug: b.slug, actorId: SEED_ADMIN_ID })
    assert.equal(await engine.countRunningJobs(b.id), 2)
    assert.equal(await engine.countRunningJobs(b.id, undefined, { exceptJobId: deleteJob }), 1)
    await pool!.query(`UPDATE bulk_jobs SET status = 'succeeded', finished_at = NOW() WHERE id IN (?)`, [[move, deleteJob]])
    assert.equal(await engine.countRunningJobs(b.id, undefined, { exceptJobId: deleteJob }), 0)
    await pool!.query(`UPDATE projects SET status = 'active' WHERE id = ?`, [b.id])

    // A job on another project with no target doesn't count for B; with the move done, B archives.
    await job(c.id, 'bulk_cases', { action: 'copy', caseIds: ['x'], folderId: null })
    assert.equal(await engine.countRunningJobs(c.id), 1)
    assert.equal(await engine.countRunningJobs(b.id), 0)
    const archived = await archive.archiveProject({ actorId: SEED_ADMIN_ID, projectId: b.id })
    assert.equal(archived.status, 'archived')
    assert.equal(await status(b.id), 'archived')
    console.log('BUG-306: archive and delete refused during the move into B; B archived once it finished')
  })
})

describe('a project delete gives the drain back between slices (BUG-318)', { skip }, () => {
  let projectDelete: typeof import('./ProjectDeleteService')
  let jobs: typeof import('./BulkJobService')
  const stamp = Date.now().toString(36)
  const saved = { flag: process.env.ALLOW_PROJECT_DELETE, pass: process.env.PROJECT_DELETE_PASS_MS }

  before(async () => {
    projectDelete = await import('./ProjectDeleteService')
    jobs = await import('./BulkJobService')
    process.env.ALLOW_PROJECT_DELETE = 'true'
    // One checkpoint per pass (every pass still deletes something), so the pass count doesn't depend on machine speed.
    process.env.PROJECT_DELETE_PASS_MS = '1'
  })

  after(() => {
    for (const [key, value] of [['ALLOW_PROJECT_DELETE', saved.flag], ['PROJECT_DELETE_PASS_MS', saved.pass]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const one = async <T,>(sql: string, params: unknown[]): Promise<T> => {
    const [[row]] = (await pool!.query(sql, params)) as unknown as [T[]]
    return row!
  }

  /** An archived project with one case carrying an S3 attachment and `extra` bulk-inserted cases (one page each 1,000). */
  async function bigArchivedProject(tag: string, extra: number): Promise<{ id: string; slug: string }> {
    const { createProject } = await import('./ProjectService')
    const cases = await import('./TestCaseService')
    const { createAttachment } = await import('./AttachmentService')
    const { archiveProject } = await import('./ProjectArchiveService')
    const slug = `spec-slice-${tag}-${stamp}`
    const project = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })
    const c = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: project.id, title: 'With a file', steps: [] })
    await createAttachment({
      actorId: SEED_ADMIN_ID,
      projectId: project.id,
      entityType: 'test_case',
      entityId: c.id,
      filename: 'slice.txt',
      contentType: 'text/plain',
      contentBase64: Buffer.from(`slice ${tag}`).toString('base64'),
    })
    for (let start = 0; start < extra; start += 1000) {
      const rows: unknown[][] = []
      for (let i = start; i < Math.min(extra, start + 1000); i++) rows.push([createId(), `S-${i}`, project.id, `Bulk ${i}`, i])
      await pool!.query('INSERT INTO test_cases (id, case_ref, project_id, title, position) VALUES ?', [rows])
    }
    await archiveProject({ actorId: SEED_ADMIN_ID, projectId: project.id })
    return { id: project.id, slug }
  }

  const job = (id: string) =>
    one<{ status: string; attempts: number; passes: number | null }>(
      "SELECT status, attempts, JSON_EXTRACT(progress_payload, '$.projectDelete.passes') AS passes FROM bulk_jobs WHERE id = ?",
      [id],
    )

  it('six passes per dispatch, then queued with no attempt used; a job claimed with it runs in the same drain; the delete still finishes', async () => {
    const big = await bigArchivedProject('a', 12000)
    const other = await bigArchivedProject('q', 0)
    await pool!.query(`UPDATE projects SET status = 'active' WHERE id = ?`, [other.id])
    const { jobId } = await projectDelete.startProjectDelete({ actorId: SEED_ADMIN_ID, projectId: big.id, confirmKey: big.slug })
    const [[otherCase]] = (await pool!.query('SELECT id FROM test_cases WHERE project_id = ? LIMIT 1', [other.id])) as unknown as [Array<{ id: string }>]
    const small = await jobs.enqueueBulkJob({
      projectId: other.id,
      actorId: SEED_ADMIN_ID,
      jobType: 'run_create',
      payload: { projectId: other.id, createdBy: SEED_ADMIN_ID, name: 'Queued after the delete', caseIds: [otherCase!.id] },
    })

    const first = await jobs.drainBulkJobs({ limit: 20 })
    assert.equal(first.continued, 1)
    assert.deepEqual(await job(jobId), { status: 'queued', attempts: 0, passes: projectDelete.PROJECT_DELETE_PASSES_PER_DISPATCH })
    assert.equal((await job(small.id)).status, 'succeeded', 'the job claimed with it ran in the same drain')

    let drains = 1
    for (; drains < 40; drains++) {
      const [[left]] = (await pool!.query('SELECT COUNT(*) AS n FROM projects WHERE id = ?', [big.id])) as unknown as [Array<{ n: number }>]
      if (Number(left!.n) === 0) break
      await jobs.drainBulkJobs({ limit: 20 })
    }
    assert.ok(drains > 2, `expected several slices, got ${drains}`)
    const deleted = await one<{ passes: number }>(
      "SELECT JSON_EXTRACT(metadata, '$.passes') AS passes FROM audit_log WHERE entity_id = ? AND action = 'project.deleted'",
      [big.id],
    )
    assert.ok(Number(deleted.passes) > projectDelete.PROJECT_DELETE_PASSES_PER_DISPATCH, `passes ${deleted.passes}`)
    const [[notes]] = (await pool!.query("SELECT COUNT(*) AS n FROM notifications WHERE bulk_job_id = ? AND type = 'job_succeeded'", [jobId])) as unknown as [
      Array<{ n: number }>,
    ]
    assert.equal(Number(notes!.n), 1)
    console.log(`BUG-318: ${drains} drains, ${deleted.passes} passes, one notification`)
  })

  it('a storage failure after three slices requeues the job with one attempt used, not failed', async () => {
    const big = await bigArchivedProject('b', 25000)
    const { jobId } = await projectDelete.startProjectDelete({ actorId: SEED_ADMIN_ID, projectId: big.id, confirmKey: big.slug })
    for (let i = 0; i < 3; i++) assert.equal((await jobs.drainBulkJobs({ limit: 20 })).continued, 1)
    assert.equal((await job(jobId)).passes, 3 * projectDelete.PROJECT_DELETE_PASSES_PER_DISPATCH)
    const [[att]] = (await pool!.query('SELECT s3_bucket AS b FROM attachments_metadata WHERE project_id = ?', [big.id])) as unknown as [
      Array<{ b: string }>,
    ]
    await pool!.query("UPDATE attachments_metadata SET s3_bucket = 'testlane-spec-missing-bucket' WHERE project_id = ?", [big.id])
    let failedAt = 0
    for (let i = 0; i < 20 && !failedAt; i++) {
      const r = await jobs.drainBulkJobs({ limit: 20 })
      if (r.requeued > 0) failedAt = i + 1
    }
    assert.ok(failedAt > 0, 'the storage failure was reached')
    const after = await job(jobId)
    assert.equal(after.status, 'queued')
    assert.equal(after.attempts, 1, 'only the failed slice used an attempt')
    // Storage back: the delete finishes.
    await pool!.query('UPDATE attachments_metadata SET s3_bucket = ? WHERE project_id = ?', [att!.b, big.id])
    for (let i = 0; i < 40; i++) {
      const [[left]] = (await pool!.query('SELECT COUNT(*) AS n FROM projects WHERE id = ?', [big.id])) as unknown as [Array<{ n: number }>]
      if (Number(left!.n) === 0) break
      await jobs.drainBulkJobs({ limit: 20 })
    }
    const [[gone]] = (await pool!.query('SELECT COUNT(*) AS n FROM projects WHERE id = ?', [big.id])) as unknown as [Array<{ n: number }>]
    assert.equal(Number(gone!.n), 0)
    console.log(`BUG-318: storage failure ${failedAt} drain(s) after three slices requeued with attempts 1; finished after`)
  })
})

describe('a project stuck in deleting goes back to Archived (BUG-319)', { skip: skipDb }, () => {
  let projectDelete: typeof import('./ProjectDeleteService')
  let jobs: typeof import('./BulkJobService')
  const stamp = Date.now().toString(36)
  const saved = process.env.ALLOW_PROJECT_DELETE

  before(async () => {
    projectDelete = await import('./ProjectDeleteService')
    jobs = await import('./BulkJobService')
    process.env.ALLOW_PROJECT_DELETE = 'true'
  })

  after(() => {
    if (saved === undefined) delete process.env.ALLOW_PROJECT_DELETE
    else process.env.ALLOW_PROJECT_DELETE = saved
  })

  /** A small archived project whose delete has just started (status `deleting`, its job queued). */
  async function deleting(tag: string): Promise<{ id: string; jobId: string }> {
    const { createProject } = await import('./ProjectService')
    const { archiveProject } = await import('./ProjectArchiveService')
    const slug = `spec-stuck-${tag}-${stamp}`
    const project = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })
    await archiveProject({ actorId: SEED_ADMIN_ID, projectId: project.id })
    const { jobId } = await projectDelete.startProjectDelete({ actorId: SEED_ADMIN_ID, projectId: project.id, confirmKey: slug })
    return { id: project.id, jobId }
  }

  const status = async (projectId: string) => {
    const [[row]] = (await pool!.query('SELECT status FROM projects WHERE id = ?', [projectId])) as unknown as [Array<{ status: string }>]
    return row!.status
  }
  const failedRows = async (projectId: string) => {
    const [rows] = (await pool!.query(
      "SELECT JSON_EXTRACT(metadata, '$.recovered') AS recovered, JSON_EXTRACT(metadata, '$.jobId') AS jobId FROM audit_log WHERE entity_id = ? AND action = 'project.delete_failed'",
      [projectId],
    )) as unknown as [Array<{ recovered: unknown; jobId: string | null }>]
    return rows
  }

  it('(a) a failed job left the project deleting: the next drain puts it back once, with recovered and the job id', async () => {
    const p = await deleting('a')
    // The crash: the job row failed, the restore never ran.
    await pool!.query("UPDATE bulk_jobs SET status = 'failed', finished_at = NOW(), last_error = 'crash' WHERE id = ?", [p.jobId])
    await jobs.drainBulkJobs({ limit: 1 })
    assert.equal(await status(p.id), 'archived')
    let rows = await failedRows(p.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.recovered, true)
    assert.equal(rows[0]!.jobId, p.jobId)
    await jobs.drainBulkJobs({ limit: 1 })
    rows = await failedRows(p.id)
    assert.equal(rows.length, 1, 'a second drain writes no second row')
  })

  it('(b) the job row is gone: recovered, with a null job id', async () => {
    const p = await deleting('b')
    await pool!.query('DELETE FROM bulk_jobs WHERE id = ?', [p.jobId])
    await jobs.drainBulkJobs({ limit: 1 })
    assert.equal(await status(p.id), 'archived')
    const rows = await failedRows(p.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.recovered, true)
    assert.equal(rows[0]!.jobId, null)
  })

  it('(c) a deleting project whose job is queued is left alone', async () => {
    const p = await deleting('c')
    // Out of the drain's reach, so only the recovery looks at it.
    await pool!.query('UPDATE bulk_jobs SET ready = 0 WHERE id = ?', [p.jobId])
    try {
      await projectDelete.recoverStuckProjectDeletes()
      assert.equal(await status(p.id), 'deleting')
      assert.equal((await failedRows(p.id)).length, 0)
    } finally {
      await pool!.query("UPDATE bulk_jobs SET status = 'failed', finished_at = NOW() WHERE id = ?", [p.jobId])
      await projectDelete.restoreArchivedAfterFailedDeleteOf([p.jobId])
    }
  })

  it('(d) two recoveries at once write one audit row', async () => {
    const p = await deleting('d')
    await pool!.query("UPDATE bulk_jobs SET status = 'failed', finished_at = NOW(), last_error = 'crash' WHERE id = ?", [p.jobId])
    await Promise.all([projectDelete.recoverStuckProjectDeletes(), projectDelete.recoverStuckProjectDeletes()])
    assert.equal(await status(p.id), 'archived')
    assert.equal((await failedRows(p.id)).length, 1)
  })
})

describe('queuing a job checks its project under the lock archive takes (BUG-324)', { skip: skipDb }, () => {
  let jobs: typeof import('./BulkJobService')
  let archive: typeof import('./ProjectArchiveService')
  const stamp = Date.now().toString(36)
  const jobIds: string[] = []

  before(async () => {
    jobs = await import('./BulkJobService')
    archive = await import('./ProjectArchiveService')
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
  })

  async function newProject(tag: string): Promise<string> {
    const { createProject } = await import('./ProjectService')
    const slug = `spec-enq-${tag}-${stamp}`
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  /** Whether `promise` is still pending after `ms`. */
  async function pendingAfter(promise: Promise<unknown>, ms: number): Promise<boolean> {
    const settled = Symbol('settled')
    const winner = await Promise.race([promise.then(() => settled, () => settled), new Promise((r) => setTimeout(() => r('pending'), ms))])
    return winner === 'pending'
  }

  const status = async (projectId: string) => {
    const [[row]] = (await pool!.query('SELECT status FROM projects WHERE id = ?', [projectId])) as unknown as [Array<{ status: string }>]
    return row!.status
  }

  it('(a) an enqueue waiting on an archive’s lock is refused PROJECT_NOT_ACTIVE and writes no job row', async () => {
    const p = await newProject('a-target')
    const q = await newProject('a-source')
    const marker = `bug324-a-${stamp}`
    const conn = await pool!.getConnection()
    try {
      await conn.beginTransaction()
      await conn.query('SELECT id FROM projects WHERE id = ? FOR UPDATE', [p])
      const enqueue = jobs.enqueueBulkJob({
        projectId: q,
        actorId: SEED_ADMIN_ID,
        jobType: 'bulk_cases',
        payload: { action: 'move', caseIds: ['x'], folderId: null, targetProjectId: p, marker },
        ready: false,
      })
      enqueue.catch(() => {})
      assert.equal(await pendingAfter(enqueue, 500), true, 'the enqueue waits for the archive’s lock')
      await conn.query("UPDATE projects SET status = 'archived' WHERE id = ?", [p])
      await conn.commit()
      await assert.rejects(enqueue, (err: unknown) => {
        assert.ok(err instanceof jobs.BulkJobServiceError)
        assert.equal(err.code, 'PROJECT_NOT_ACTIVE')
        return true
      })
    } finally {
      conn.release()
    }
    const [[row]] = (await pool!.query("SELECT COUNT(*) AS n FROM bulk_jobs WHERE JSON_EXTRACT(payload, '$.marker') = ?", [marker])) as unknown as [
      Array<{ n: number }>,
    ]
    assert.equal(Number(row!.n), 0)
  })

  it('(b) an archive waiting on an enqueue’s lock sees its job and is refused PROJECT_HAS_RUNNING_JOBS', async () => {
    const p = await newProject('b-target')
    const q = await newProject('b-source')
    const conn = await pool!.getConnection()
    const id = createId()
    jobIds.push(id)
    try {
      await conn.beginTransaction()
      await conn.query('SELECT id FROM projects WHERE id = ? FOR SHARE', [p])
      await conn.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, attempts) VALUES (?, ?, ?, 'bulk_cases', ?, 'queued', 0, 0)`,
        [id, q, SEED_ADMIN_ID, JSON.stringify({ action: 'move', caseIds: ['x'], folderId: null, targetProjectId: p })],
      )
      const archiving = archive.archiveProject({ actorId: SEED_ADMIN_ID, projectId: p })
      archiving.catch(() => {})
      assert.equal(await pendingAfter(archiving, 500), true, 'the archive waits for the enqueue’s lock')
      await conn.commit()
      await assert.rejects(archiving, (err: unknown) => {
        assert.ok(err instanceof archive.ProjectArchiveError)
        assert.equal(err.code, 'PROJECT_HAS_RUNNING_JOBS')
        return true
      })
    } finally {
      conn.release()
    }
    assert.equal(await status(p), 'active')
  })

  it('an enqueue on an active project, and a transfer into one, still queue', async () => {
    const p = await newProject('c-target')
    const q = await newProject('c-source')
    const job = await jobs.enqueueBulkJob({
      projectId: q,
      actorId: SEED_ADMIN_ID,
      jobType: 'bulk_cases',
      payload: { action: 'move', caseIds: ['x'], folderId: null, targetProjectId: p },
      ready: false,
    })
    jobIds.push(job.id)
    assert.equal(job.status, 'queued')
  })
})
