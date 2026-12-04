/**
 * BUG-310: the sorted reads of bulk_jobs keep working while a job with a multi-megabyte payload exists. A sort
 * that carries a row's JSON in MySQL's 256 KB sort buffer fails with ERROR 1038 "Out of sort memory" (BUG-215's
 * audit log hit the same limit); the job lists sort ids only and fetch the page by id. Fixture rows are written by
 * SQL: about 30 small jobs and one failed bulk_cases job whose payload holds 150,000 resolved case ids (~4 MB) and
 * whose progress_payload is ~1 MB. Writes data, so it runs only on a disposable database
 * (src/testing/disposable-db.ts). Run from packages/db: pnpm test:bulk-job-reads-db
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('sorted bulk_jobs reads beside a 4 MB job (BUG-310)', { skip }, () => {
  let bulk: typeof import('./BulkJobService')
  const stamp = Date.now().toString(36)
  const jobIds: string[] = []
  const projectIds: string[] = []
  let projectId = ''
  let deletingProjectId = ''
  let bigId = ''

  const query = async <T>(text: string, params: unknown[]): Promise<T[]> => (await pool!.query(text, params))[0] as T[]

  async function insertJob(values: {
    projectId: string
    jobType: string
    status: string
    payload: string
    progress: string
  }): Promise<string> {
    const id = createId()
    jobIds.push(id)
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, progress_payload, status, ready, attempts, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, IF(? IN ('succeeded', 'failed'), NOW(), NULL))`,
      [id, values.projectId, SEED_ADMIN_ID, values.jobType, values.payload, values.progress, values.status, values.status],
    )
    return id
  }

  before(async () => {
    bulk = await import('./BulkJobService')
    const { createProject } = await import('./ProjectService')
    for (const tag of ['reads', 'reads-deleting']) {
      const slug = `spec-${tag}-${stamp}`
      projectIds.push((await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id)
    }
    ;[projectId, deletingProjectId] = projectIds

    const statuses = ['queued', 'running', 'succeeded', 'failed']
    const types = ['plan_set_cases', 'import_run', 'run_create', 'bulk_cases', 'automation_ingest']
    for (let i = 0; i < 30; i += 1) {
      await insertJob({
        projectId,
        jobType: types[i % types.length]!,
        status: statuses[i % statuses.length]!,
        payload: JSON.stringify({ importId: `spec-imp-${stamp}-${i}`, action: 'move' }),
        progress: JSON.stringify({ processed: i, total: 30, message: 'small' }),
      })
    }
    const resolvedCaseIds = Array.from({ length: 150_000 }, () => createId())
    bigId = await insertJob({
      projectId,
      jobType: 'bulk_cases',
      status: 'failed',
      payload: JSON.stringify({ action: 'move', resolvedCaseIds }),
      progress: JSON.stringify({ processed: 0, total: 150_000, message: 'big', done: resolvedCaseIds.slice(0, 36_000) }),
    })
    // A project left `deleting` whose failed delete job is as big: the recovery read loads that job.
    await pool!.query("UPDATE projects SET status = 'deleting' WHERE id = ?", [deletingProjectId])
    await insertJob({
      projectId: deletingProjectId,
      jobType: 'project_delete',
      status: 'failed',
      payload: JSON.stringify({ resolvedCaseIds }),
      progress: JSON.stringify({ message: 'big' }),
    })
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    if (projectIds.length > 0) {
      await pool!.query('DELETE FROM audit_log WHERE project_id IN (?) OR entity_id IN (?)', [projectIds, projectIds])
      await pool!.query('DELETE FROM ref_counters WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM project_roles WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM projects WHERE id IN (?)', [projectIds])
    }
    await pool?.end()
  })

  it('the import job lookups answer', async () => {
    const match = await bulk.findImportRunJobForSession(`spec-imp-${stamp}-1`, SEED_ADMIN_ID)
    assert.equal(match?.jobType, 'import_run')
    assert.equal(await bulk.findImportRunJobForSession(`spec-imp-${stamp}-none`, SEED_ADMIN_ID), null)
    const active = await bulk.findActiveImportJobForActor(SEED_ADMIN_ID)
    assert.ok(active === null || ['queued', 'running'].includes(active.status))
  })

  it('every listBulkJobs scope and state answers, the 4 MB job included', async () => {
    const lists = [
      await bulk.listBulkJobs({ scope: 'mine', actorId: SEED_ADMIN_ID, state: 'active' }),
      await bulk.listBulkJobs({ scope: 'mine', actorId: SEED_ADMIN_ID, state: 'finished', limit: 100 }),
      await bulk.listBulkJobs({ scope: 'mine', actorId: SEED_ADMIN_ID, state: 'all', limit: 100 }),
      await bulk.listBulkJobs({ scope: 'org', actorId: SEED_ADMIN_ID, limit: 100 }),
      await bulk.listBulkJobs({ scope: 'org', actorId: SEED_ADMIN_ID, projectId, includeTotal: true, limit: 100 }),
      await bulk.listBulkJobs({ scope: 'org', actorId: SEED_ADMIN_ID, status: 'failed', limit: 100 }),
    ]
    assert.ok(lists[1]!.items.some((item) => item.id === bigId), 'Finished lists the big job')
    assert.ok(lists[4]!.items.some((item) => item.id === bigId), "the project's list has it")
    assert.equal(lists[4]!.total, 31)
    const big = lists[4]!.items.find((item) => item.id === bigId)!
    assert.equal(big.status, 'failed')
    assert.equal(big.action, 'move')
    assert.equal(big.message, 'big')
  })

  it('the project-delete recovery and the run ingest reads answer', async () => {
    const { recoverStuckProjectDeletes } = await import('./ProjectDeleteService')
    const { loadRunIngestStates } = await import('../src/runs/read')
    assert.equal(await recoverStuckProjectDeletes(), 1, 'the deleting project was read with its job and recovered')
    assert.equal((await query<{ status: string }>('SELECT status FROM projects WHERE id = ?', [deletingProjectId]))[0]!.status, 'archived')
    assert.equal((await loadRunIngestStates(projectId, ['no-such-run'])).size, 0)
  })

  /** Two pages of a list, by its `before` cursor. */
  async function twoPages(input: Parameters<typeof bulk.listBulkJobs>[0]): Promise<string[]> {
    const first = await bulk.listBulkJobs({ ...input, limit: 10 })
    const second = await bulk.listBulkJobs({ ...input, limit: 10, before: first.items.at(-1)!.id })
    return [...first.items, ...second.items].map((item) => item.id)
  }

  it('paging lists the same ids in the same order as a plain sort by id (org, then mine)', async () => {
    const org = await query<{ id: string }>(
      'SELECT j.id FROM bulk_jobs j JOIN projects p ON p.id = j.project_id WHERE p.org_id = ? ORDER BY j.id DESC LIMIT 20',
      [SEED_ORG_ID],
    )
    assert.deepEqual(await twoPages({ scope: 'org', actorId: SEED_ADMIN_ID }), org.map((r) => r.id))
    const mine = await query<{ id: string }>('SELECT id FROM bulk_jobs WHERE actor_id = ? ORDER BY id DESC LIMIT 20', [SEED_ADMIN_ID])
    assert.deepEqual(await twoPages({ scope: 'mine', actorId: SEED_ADMIN_ID }), mine.map((r) => r.id))
    const finished = await query<{ id: string }>(
      "SELECT id FROM bulk_jobs WHERE actor_id = ? AND status IN ('succeeded', 'failed') ORDER BY id DESC LIMIT 20",
      [SEED_ADMIN_ID],
    )
    assert.deepEqual(await twoPages({ scope: 'mine', actorId: SEED_ADMIN_ID, state: 'finished' }), finished.map((r) => r.id))
  })
})
