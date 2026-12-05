/**
 * VF-40 (Automated results ingestion API): AutomationIngestService against a real database. A Project
 * Administrator posts parsed reports; runs, folders, cases and results are checked in SQL.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db: pnpm test:automation-db
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import type { ParsedReport, ParsedTest } from '../src/automation/formats'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const report = (tests: ParsedTest[], startedAt: Date | null = null): ParsedReport => ({ startedAt, tests, duplicates: 0, unnamed: 0 })
const pass = (classname: string, name: string): ParsedTest => ({ classname, name, status: 'pass', comment: null })

describe('automation ingest (VF-40)', { skip }, () => {
  let ingest: typeof import('./AutomationIngestService')
  let job: typeof import('./AutomationIngestJob')
  let bulk: typeof import('./BulkJobService')
  let createProject: typeof import('./ProjectService').createProject
  const stamp = Date.now().toString(36)
  const ids = { pa: createId(), editor: createId() }
  const role: Record<string, string> = {}
  const fieldIds: string[] = []
  /** BUG-342: every project this run makes, so `after` can delete their automation_ingest jobs. */
  const projectIds: string[] = []
  let projectId = ''

  const query = async <T>(sql: string, params: unknown[]): Promise<T[]> => (await pool!.query(sql, params))[0] as T[]

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-auto-${tag}-${stamp}`
    const id = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    projectIds.push(id)
    for (const [userId, roleName] of [[ids.pa, 'Project Administrator'], [ids.editor, 'Editor']] as const) {
      await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
        createId(),
        id,
        userId,
        role[roleName],
      ])
    }
    return id
  }

  before(async () => {
    ingest = await import('./AutomationIngestService')
    job = await import('./AutomationIngestJob')
    bulk = await import('./BulkJobService')
    createProject = (await import('./ProjectService')).createProject
    for (const r of await query<{ id: string; name: string }>(
      'SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1',
      [SEED_ORG_ID],
    )) {
      role[r.name] = r.id
    }
    for (const [id, tag] of [[ids.pa, 'pa'], [ids.editor, 'editor']] as const) {
      await pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
        id,
        SEED_ORG_ID,
        `spec-auto-${tag}-${stamp}@example.test`,
        `Spec CI ${tag}`,
        role.Viewer,
      ])
    }
    projectId = await newProject('main')
  })

  after(async () => {
    if (fieldIds.length > 0) await pool!.query('DELETE FROM custom_field_definitions WHERE id IN (?)', [fieldIds])
    // BUG-342: the hand-made jobs (the last `running` one has no locked_at, so nothing ever reclaims it) and the
    // crash test's queued job would stay in the database; delete this run's own projects' jobs (chunks cascade).
    if (projectIds.length > 0) {
      await pool!.query("DELETE FROM bulk_jobs WHERE job_type = 'automation_ingest' AND project_id IN (?)", [projectIds])
    }
    await pool?.end()
  })

  it('first post: a run, Automated/<source>, a case per test by hash, a result per test', async () => {
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId,
      source: 'my-api-tests',
      runName: 'Nightly',
      format: 'junit',
      fields: { env_name: 'staging', aut_version: '4.2.0' },
      report: report([pass('auth.Login', 'signs in'), pass('auth.Login', 'signs out'), pass('shop.Cart', 'adds an item')]),
    })
    assert.equal(out.run.created, true)
    assert.equal(out.run.title, 'Nightly')
    assert.deepEqual(out.cases, { created: 3, existing: 0 })
    assert.deepEqual(out.results, { pass: 3, fail: 0, blocked: 0, skip: 0, notRun: 0 })
    assert.deepEqual(out.errors, [])

    const [run] = await query<{ is_automated: number; automation_source: string; automation_fields: unknown; environment: string }>(
      'SELECT is_automated, automation_source, automation_fields, environment FROM test_runs WHERE id = ?',
      [out.run.id],
    )
    assert.equal(run.is_automated, 1)
    assert.equal(run.automation_source, 'my-api-tests')
    const fields = typeof run.automation_fields === 'string' ? JSON.parse(run.automation_fields) : run.automation_fields
    assert.deepEqual(fields, { env_name: 'staging', aut_version: '4.2.0' })
    assert.equal(run.environment, 'staging')

    const folders = await query<{ id: string; parent_id: string | null; name: string; external_id: string }>(
      "SELECT id, parent_id, name, external_id FROM folders WHERE project_id = ? AND external_source = 'automation'",
      [projectId],
    )
    const root = folders.find((f) => f.external_id === 'folder')
    const child = folders.find((f) => f.external_id === 'folder:my-api-tests')
    assert.equal(root?.name, 'Automated')
    assert.equal(root?.parent_id, null)
    assert.equal(child?.name, 'my-api-tests')
    assert.equal(child?.parent_id, root?.id)

    const rows = await query<{ title: string; folder_id: string; automation_status: string; external_id: string }>(
      "SELECT title, folder_id, automation_status, external_id FROM test_cases WHERE project_id = ? AND external_source = 'automation' ORDER BY title",
      [projectId],
    )
    assert.deepEqual(
      rows.map((r) => r.title),
      ['auth.Login › signs in', 'auth.Login › signs out', 'shop.Cart › adds an item'],
    )
    for (const r of rows) {
      assert.equal(r.folder_id, child?.id)
      assert.equal(r.automation_status, 'automated')
      assert.match(r.external_id, /^[0-9a-f]{64}$/)
    }
    assert.equal(rows[0].external_id, ingest.automationTestId('my-api-tests', { classname: 'auth.Login', name: 'signs in' }))

    const results = await query<{ status: string }>('SELECT status FROM test_run_cases WHERE test_run_id = ?', [out.run.id])
    assert.deepEqual(results.map((r) => r.status), ['pass', 'pass', 'pass'])
    const [audit] = await query<{ c: number }>(
      "SELECT COUNT(*) AS c FROM audit_log WHERE entity_id = ? AND action = 'run.automation_ingested'",
      [out.run.id],
    )
    assert.equal(Number(audit.c), 1)
  })

  it('second post with the same run name: same run, one new case, the failure recorded', async () => {
    const first = (await query<{ id: string }>("SELECT id FROM test_runs WHERE project_id = ? AND title = 'Nightly'", [projectId]))[0]
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId,
      source: 'my-api-tests',
      runName: 'Nightly',
      format: 'junit',
      fields: {},
      report: report([
        pass('auth.Login', 'signs in'),
        { classname: 'auth.Login', name: 'signs out', status: 'fail', comment: '[AssertionError] expected 200\nat line 3' },
        pass('shop.Cart', 'adds an item'),
        pass('shop.Cart', 'removes an item'),
      ]),
    })
    assert.equal(out.run.created, false)
    assert.equal(out.run.id, first.id)
    assert.deepEqual(out.cases, { created: 1, existing: 3 })
    assert.deepEqual(out.results, { pass: 3, fail: 1, blocked: 0, skip: 0, notRun: 0 })
    const members = await query<{ snapshot_title: string; status: string; comment: string | null }>(
      'SELECT snapshot_title, status, comment FROM test_run_cases WHERE test_run_id = ? ORDER BY snapshot_title',
      [out.run.id],
    )
    assert.equal(members.length, 4)
    const failed = members.find((m) => m.snapshot_title === 'auth.Login › signs out')
    assert.equal(failed?.status, 'fail')
    assert.equal(failed?.comment, '[AssertionError] expected 200\nat line 3')
    // No field sent: the run keeps the fields of the first post.
    const [run] = await query<{ automation_fields: unknown }>('SELECT automation_fields FROM test_runs WHERE id = ?', [out.run.id])
    const fields = typeof run.automation_fields === 'string' ? JSON.parse(run.automation_fields) : run.automation_fields
    assert.deepEqual(fields, { env_name: 'staging', aut_version: '4.2.0' })
  })

  it('recycled and archived cases are reported (RECYCLED, CASE_ARCHIVED) with no result; the rest are written', async () => {
    // A case with results can't be recycled through the service (CASE_HAS_RESULTS), so the bin state is set
    // directly, as recycleCase would leave it.
    await pool!.query(
      "UPDATE test_cases SET recycled_at = NOW(), recycled_by = ? WHERE project_id = ? AND title = 'shop.Cart › removes an item'",
      [SEED_ADMIN_ID, projectId],
    )
    await pool!.query("UPDATE test_cases SET is_archived = 1 WHERE project_id = ? AND title = 'shop.Cart › adds an item'", [projectId])
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId,
      source: 'my-api-tests',
      format: 'junit',
      fields: {},
      report: report(
        [pass('auth.Login', 'signs in'), pass('shop.Cart', 'removes an item'), pass('shop.Cart', 'adds an item')],
        new Date('2026-10-28T14:05:00Z'),
      ),
    })
    assert.equal(out.run.created, true)
    assert.equal(out.run.title, 'my-api-tests 2026-10-28 14:05 UTC')
    assert.deepEqual(out.results, { pass: 1, fail: 0, blocked: 0, skip: 0, notRun: 0 })
    assert.deepEqual(
      out.errors.map((e) => [e.test, e.code]),
      [
        ['shop.Cart › removes an item', 'RECYCLED'],
        ['shop.Cart › adds an item', 'CASE_ARCHIVED'],
      ],
    )
    const [count] = await query<{ c: number }>('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [out.run.id])
    assert.equal(Number(count.c), 1)
  })

  it('a required custom field does not stop the run (D4)', async () => {
    const p = await newProject('required')
    const fieldId = createId()
    fieldIds.push(fieldId)
    await pool!.query(
      "INSERT INTO custom_field_definitions (id, org_id, name, type, required, enabled) VALUES (?, ?, ?, 'text', 1, 1)",
      [fieldId, SEED_ORG_ID, `Spec required ${stamp}`],
    )
    await pool!.query('INSERT INTO custom_field_project_assignments (id, field_id, project_id, active) VALUES (?, ?, ?, 1)', [
      createId(),
      fieldId,
      p,
    ])
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'web-e2e',
      format: 'junit',
      fields: {},
      report: report([pass('a', 'one'), pass('a', 'two')]),
    })
    assert.equal(out.run.created, true)
    assert.deepEqual(out.results, { pass: 2, fail: 0, blocked: 0, skip: 0, notRun: 0 })
    const [count] = await query<{ c: number }>('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [out.run.id])
    assert.equal(Number(count.c), 2)
  })

  it('an Editor is refused (INSUFFICIENT_PERMISSIONS)', async () => {
    await assert.rejects(
      ingest.ingestReport({
        actorId: ids.editor,
        projectId,
        source: 'my-api-tests',
        format: 'junit',
        fields: {},
        report: report([pass('a', 'one')]),
      }),
      (err: unknown) => err instanceof Error && err.name === 'InsufficientPermissionsError',
    )
  })

  it('501 tests are refused in the request (REPORT_TOO_LARGE; the route queues them), nothing written', async () => {
    const before = await query<{ c: number }>('SELECT COUNT(*) AS c FROM test_runs WHERE project_id = ?', [projectId])
    await assert.rejects(
      ingest.ingestReport({
        actorId: ids.pa,
        projectId,
        source: 'my-api-tests',
        format: 'junit',
        fields: {},
        report: report(Array.from({ length: 501 }, (_, i) => pass('big', `t${i}`))),
      }),
      (err: unknown) => err instanceof ingest.AutomationIngestError && err.code === 'REPORT_TOO_LARGE',
    )
    const afterCount = await query<{ c: number }>('SELECT COUNT(*) AS c FROM test_runs WHERE project_id = ?', [projectId])
    assert.equal(Number(afterCount[0].c), Number(before[0].c))
  })

  // ── task-03: reports over 500 tests as an automation_ingest job ─────────────

  const many = (cls: string, from: number, to: number): ParsedTest[] =>
    Array.from({ length: to - from }, (_, k) => {
      const i = from + k
      return { classname: cls, name: `t${String(i).padStart(5, '0')}`, status: i % 10 === 3 ? 'fail' : 'pass', comment: i % 10 === 3 ? '[failure] boom' : null }
    })

  async function jobRow(jobId: string) {
    const { db } = await import('../src/index')
    const { bulkJobs } = await import('../schema')
    const { eq } = await import('drizzle-orm')
    const [row] = await db.select().from(bulkJobs).where(eq(bulkJobs.id, jobId)).limit(1)
    return row
  }

  /** Drains until this job has finished (the drain also takes any other ready job on the lane database). */
  async function drainUntilDone(jobId: string): Promise<{ status: string; dispatches: number }> {
    for (let dispatches = 1; dispatches <= 20; dispatches++) {
      await bulk.drainBulkJobs({ limit: 20 })
      const row = await jobRow(jobId)
      if (row.status === 'succeeded' || row.status === 'failed') return { status: row.status, dispatches }
    }
    throw new Error('job did not finish in 20 drains')
  }

  const count = async (sql: string, params: unknown[]) => Number((await query<{ c: number }>(sql, params))[0].c)

  it('1,200 tests: queued in three chunks, then one run with 1,200 cases and results', async () => {
    const p = await newProject('job')
    const { jobId } = await job.enqueueAutomationIngest({
      actorId: ids.pa,
      projectId: p,
      source: 'bulk-api',
      format: 'junit',
      fields: { env_name: 'nightly' },
      report: report(many('bulk.Suite', 0, 1200)),
    })
    const [queued] = await query<{ status: string; ready: number; job_type: string }>('SELECT status, ready, job_type FROM bulk_jobs WHERE id = ?', [jobId])
    assert.deepEqual({ ...queued, ready: Number(queued.ready) }, { status: 'queued', ready: 1, job_type: 'automation_ingest' })
    assert.equal(await count('SELECT COUNT(*) AS c FROM bulk_job_chunks WHERE job_id = ?', [jobId]), 3)

    const done = await drainUntilDone(jobId)
    assert.equal(done.status, 'succeeded')
    const row = await jobRow(jobId)
    const progress = row.progressPayload as Record<string, any>
    assert.ok(row.resultEntityId)
    assert.deepEqual(progress.cases, { created: 1200, existing: 0 })
    assert.equal(progress.results.pass + progress.results.fail + progress.results.skip, 1200)
    assert.equal(progress.results.fail, 120)
    assert.equal(progress.run.created, true)
    assert.equal(await count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [row.resultEntityId]), 1200)
    assert.equal(await count("SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ? AND status <> 'not_run'", [row.resultEntityId]), 1200)
    // A succeeded job's chunks are deleted with it, as every job's.
    assert.equal(await count('SELECT COUNT(*) AS c FROM bulk_job_chunks WHERE job_id = ?', [jobId]), 0)
    const [run] = await query<{ is_automated: number; environment: string }>('SELECT is_automated, environment FROM test_runs WHERE id = ?', [row.resultEntityId])
    assert.equal(run.is_automated, 1)
    assert.equal(run.environment, 'nightly')
    assert.equal(await count("SELECT COUNT(*) AS c FROM audit_log WHERE entity_id = ? AND action = 'run.automation_ingested'", [row.resultEntityId]), 1)
  })

  it('a chunk run again after a crash duplicates nothing', async () => {
    const p = await newProject('crash')
    const { jobId } = await job.enqueueAutomationIngest({
      actorId: ids.pa,
      projectId: p,
      source: 'crash-api',
      format: 'junit',
      fields: {},
      report: report(many('crash.Suite', 0, 1200)),
    })
    // The job function itself, as the drain would call it (the drain deletes the chunks on success).
    const first = await job.runAutomationIngestJob(await jobRow(jobId), { at: Date.now() })
    const runId = first.resultEntityId!
    // A crash in chunk 1: it went back to pending before its done mark.
    await pool!.query("UPDATE bulk_job_chunks SET status = 'pending', result = NULL WHERE job_id = ? AND chunk_index = 1", [jobId])
    const second = await job.runAutomationIngestJob(await jobRow(jobId), { at: Date.now() })
    assert.equal(second.resultEntityId, runId)
    assert.equal(second.progress.results!.pass + second.progress.results!.fail + second.progress.results!.skip, 1200)
    assert.equal(await count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [runId]), 1200)
    assert.equal(
      await count("SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ? AND external_source = 'automation'", [p]),
      1200,
    )
    assert.equal(await count('SELECT COUNT(*) AS c FROM test_runs WHERE project_id = ?', [p]), 1)
    // BUG-465: the re-run chunk writes no second set of tries (one attempt per test; these tests have no tries).
    assert.equal(
      await count(
        'SELECT COUNT(*) AS c FROM run_case_attempts rca JOIN test_run_cases trc ON trc.id = rca.test_run_case_id WHERE trc.test_run_id = ?',
        [runId],
      ),
      1200,
    )
    assert.equal(
      await count(
        'SELECT COUNT(*) AS c FROM run_case_attempts rca JOIN test_run_cases trc ON trc.id = rca.test_run_case_id WHERE trc.test_run_id = ? AND rca.attempt_no > 1',
        [runId],
      ),
      0,
    )
  })

  it('one run name across two overlapping 600-test posts: one run with every test', async () => {
    const p = await newProject('shards')
    for (const [from, to] of [[0, 600], [300, 900]]) {
      const { jobId } = await job.enqueueAutomationIngest({
        actorId: ids.pa,
        projectId: p,
        source: 'shard-api',
        runName: 'Nightly shards',
        format: 'junit',
        fields: {},
        report: report(many('shard.Suite', from, to)),
      })
      assert.equal((await drainUntilDone(jobId)).status, 'succeeded')
    }
    const runs = await query<{ id: string }>("SELECT id FROM test_runs WHERE project_id = ? AND title = 'Nightly shards'", [p])
    assert.equal(runs.length, 1)
    assert.equal(await count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [runs[0].id]), 900)
  })

  it('five chunks give the drain back after four (BUG-318) and finish on the next dispatch', async () => {
    const p = await newProject('slices')
    const { jobId } = await job.enqueueAutomationIngest({
      actorId: ids.pa,
      projectId: p,
      source: 'slice-api',
      format: 'junit',
      fields: {},
      report: report(many('slice.Suite', 0, 2100)),
    })
    assert.equal(job.AUTOMATION_CHUNKS_PER_DISPATCH, 4)
    const done = await drainUntilDone(jobId)
    assert.deepEqual(done, { status: 'succeeded', dispatches: 2 })
    const row = await jobRow(jobId)
    // The yield gave the claim's attempt back.
    assert.equal(row.attempts, 1)
    assert.equal(await count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [row.resultEntityId]), 2100)
  })

  it("BUG-340: a job re-checks the poster's access afresh, so a role removed mid-job stops it at its next dispatch", async () => {
    const { runWithRbacScope } = await import('../src/rbac/request-scope')
    const { unassignProjectRole } = await import('./ProjectService')
    const p = await newProject('revoke')
    const runName = 'Revoked mid-job'
    const post = (actorId: string) =>
      job.enqueueAutomationIngest({ actorId, projectId: p, source: 'revoke-api', runName, format: 'junit', fields: {}, report: report(many('revoke.Suite', 0, 2100)) })
    const runCases = async (runId: string) => ({
      rows: await count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [runId]),
      cases: await count('SELECT COUNT(DISTINCT test_case_id) AS c FROM test_run_cases WHERE test_run_id = ?', [runId]),
      results: await count("SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ? AND status <> 'not_run'", [runId]),
    })

    // One scope stands in for the posting request: the enqueue's check caches pa's permissions in its store, and
    // the drains run in it, as the kick's after() chain runs in the post's request (BUG-340).
    const jobId = await runWithRbacScope(async () => {
      const { jobId: queued } = await post(ids.pa)
      await bulk.drainBulkJobs({ limit: 20 })
      const sliced = await jobRow(queued)
      assert.equal(sliced.status, 'queued', 'four of five chunks, then the drain is given back')
      // Another request: an org admin removes pa's project role.
      await runWithRbacScope(() => unassignProjectRole({ actorId: SEED_ADMIN_ID, projectId: p, userId: ids.pa }))
      await bulk.drainBulkJobs({ limit: 20 })
      return queued
    })
    const failed = await jobRow(jobId)
    assert.equal(failed.status, 'failed', 'the next dispatch saw the removed role')
    assert.match(failed.lastError ?? '', /do not have access|permission/i)
    const runId = failed.resultEntityId!
    assert.deepEqual(await runCases(runId), { rows: 2000, cases: 2000, results: 2000 })

    // D6: a member with the permission re-posts the same report to the same run, which completes it.
    const { jobId: again } = await post(SEED_ADMIN_ID)
    assert.equal((await drainUntilDone(again)).status, 'succeeded')
    assert.equal((await jobRow(again)).resultEntityId, runId)
    assert.deepEqual(await runCases(runId), { rows: 2100, cases: 2100, results: 2100 })
    assert.equal(await count("SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ? AND external_source = 'automation'", [p]), 2100)
  })

  it('an Editor is refused before anything is queued', async () => {
    const before = await count("SELECT COUNT(*) AS c FROM bulk_jobs WHERE project_id = ? AND job_type = 'automation_ingest'", [projectId])
    await assert.rejects(
      job.enqueueAutomationIngest({
        actorId: ids.editor,
        projectId,
        source: 'bulk-api',
        format: 'junit',
        fields: {},
        report: report(many('x', 0, 600)),
      }),
      (err: unknown) => err instanceof Error && err.name === 'InsufficientPermissionsError',
    )
    assert.equal(await count("SELECT COUNT(*) AS c FROM bulk_jobs WHERE project_id = ? AND job_type = 'automation_ingest'", [projectId]), before)
  })
  // ── task-05: the run's ingest state (D14, D16) ───────────────────────────────

  it('a run reads the state of its newest automation_ingest job; manual runs and succeeded jobs read null', async () => {
    const reads = await import('../src/runs/read')
    const runs = await import('./TestRunService')
    const p = await newProject('ingest-state')
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'state-api',
      format: 'junit',
      fields: {},
      report: report([pass('s', 'one')]),
    })
    const runId = out.run.id
    // A small report has no job: nothing to show.
    assert.equal(await reads.getRunIngestState({ actorId: ids.pa, projectId: p, runId }), null)

    const job = async (status: string, progress: Record<string, unknown> | null) => {
      await new Promise((r) => setTimeout(r, 5)) // ULIDs order by time: the newest id is the newest job
      const id = createId()
      await pool!.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, progress_payload, status, ready, attempts, result_entity_id)
         VALUES (?, ?, ?, 'automation_ingest', '{}', ?, ?, 1, 1, ?)`,
        [id, p, ids.pa, progress ? JSON.stringify(progress) : null, status, runId],
      )
      return id
    }
    const state = () => reads.getRunIngestState({ actorId: ids.pa, projectId: p, runId })

    const running = await job('running', { phase: 'results', processed: 500, total: 1200, message: 'Recording results in RUN-0001' })
    assert.deepEqual(await state(), { jobId: running, status: 'running', processed: 500, total: 1200, message: 'Recording results in RUN-0001' })
    await pool!.query("UPDATE bulk_jobs SET status = 'queued' WHERE id = ?", [running])
    assert.equal((await state())?.status, 'running', 'queued between dispatches still counts as running')
    await pool!.query("UPDATE bulk_jobs SET status = 'succeeded', finished_at = NOW() WHERE id = ?", [running])
    assert.equal(await state(), null, 'a succeeded job shows nothing, though its row exists')

    const failed = await job('failed', null)
    assert.deepEqual(await state(), { jobId: failed, status: 'failed', processed: 0, total: null, message: null })
    await job('succeeded', { phase: 'done', processed: 1, total: 1 })
    assert.equal(await state(), null, 'a later success clears an earlier failure')

    // A reused run: an older succeeded job never hides a newer running one.
    const again = await job('running', { processed: 0, total: 600 })
    assert.equal((await state())?.jobId, again)
    const listed = await reads.listProjectRunSummaries({ actorId: ids.pa, projectId: p, limit: 10 })
    assert.equal(listed.find((r) => r.id === runId)?.ingest?.status, 'running')
    const summary = await reads.getRunSummary({ actorId: ids.pa, projectId: p, runId })
    assert.equal(summary.ingest?.jobId, again)

    const manual = await runs.createRun({ projectId: p, createdBy: SEED_ADMIN_ID, name: 'Manual', caseIds: [] })
    assert.equal(await reads.getRunIngestState({ actorId: ids.pa, projectId: p, runId: manual.id }), null)
    assert.equal(listed.find((r) => r.id === manual.id), undefined)
    const relisted = await reads.listProjectRunSummaries({ actorId: ids.pa, projectId: p, limit: 10 })
    assert.equal(relisted.find((r) => r.id === manual.id)?.ingest, null)
  })

  it('the ingest read refuses a user who is not a member of the project', async () => {
    const reads = await import('../src/runs/read')
    const outsider = createId()
    await pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
      outsider,
      SEED_ORG_ID,
      `spec-auto-outsider-${stamp}@example.test`,
      'Spec CI outsider',
      role.Viewer,
    ])
    const p = await newProject('ingest-outsider')
    const out = await ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'state-api', format: 'junit', fields: {}, report: report([pass('s', 'one')]) })
    await assert.rejects(
      reads.getRunIngestState({ actorId: outsider, projectId: p, runId: out.run.id }),
      // The summary's own check (assertViewerAccess): 403 INSUFFICIENT_PERMISSIONS on the route.
      (err: unknown) => err instanceof reads.RunReadError && err.code === 'INSUFFICIENT_PERMISSIONS',
    )
  })

  // ── WI-158a: the JSON body ──────────────────────────────────────────────────

  const jsonReport = (results: import('../src/automation/json').JsonResult[]) =>
    import('../src/automation/json').then(({ parseJsonResults }) => parseJsonResults({ results }, new Date()))

  it('WI-158a: a JSON post of three results makes the run and cases as JUnit does; written and blocked counted', async () => {
    const p = await newProject('json')
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'json-api',
      runName: 'JSON nightly',
      format: 'json',
      target: 'automated',
      runOptions: {},
      fields: { env_name: 'staging' },
      report: await jsonReport([
        { title: 'logs in', path: ['LoginSpec'], status: 'passed', duration: 1.5 },
        { title: 'logs out', path: ['LoginSpec'], status: 'failed', error: 'expected 200', detailMessage: 'stack line 1' },
        { key: 'CART-1', title: 'adds an item', status: 'blocked' },
      ]),
    })
    assert.equal(out.format, 'json')
    assert.equal(out.run.created, true)
    assert.deepEqual(out.cases, { created: 3, existing: 0 })
    assert.deepEqual(out.results, { pass: 1, fail: 1, blocked: 1, skip: 0, notRun: 0 })
    assert.deepEqual(out.errors, [])
    assert.deepEqual(out.written.map((w) => w.index), [0, 1, 2])
    const runCases = await query<{ id: string; snapshot_case_ref: string; status: string; comment: string | null; snapshot_title: string }>(
      'SELECT id, snapshot_case_ref, status, comment, snapshot_title FROM test_run_cases WHERE test_run_id = ? ORDER BY position',
      [out.run.id],
    )
    assert.deepEqual(new Set(out.written.map((w) => w.testRunCaseId)), new Set(runCases.map((r) => r.id)))
    for (const w of out.written) assert.equal(w.caseRef, runCases.find((r) => r.id === w.testRunCaseId)!.snapshot_case_ref)
    const byTitle = new Map(runCases.map((r) => [r.snapshot_title, r]))
    assert.equal(byTitle.get('LoginSpec › logs out')!.comment, 'expected 200\n\nstack line 1')
    assert.equal(byTitle.get('adds an item')!.status, 'blocked')

    // A JSON result with the path and title of an earlier JUnit test's classname and name finds the same case.
    const junit = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'json-api',
      format: 'junit',
      fields: {},
      report: report([pass('ShopSpec', 'pays')]),
    })
    assert.deepEqual(junit.cases, { created: 1, existing: 0 })
    assert.equal(junit.written[0].index, 0)
    const again = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'json-api',
      format: 'json',
      fields: {},
      report: await jsonReport([{ path: ['ShopSpec'], title: 'pays', status: 'failed', error: 'declined' }]),
    })
    assert.deepEqual(again.cases, { created: 0, existing: 1 })
  })

  it('WI-158a: 501 JSON results go through the job with the same counts; errors carry their index', async () => {
    const p = await newProject('json-job')
    const results = Array.from({ length: 501 }, (_, i) => ({
      title: `t${String(i).padStart(4, '0')}`,
      path: ['Bulk'],
      status: (i % 3 === 0 ? 'failed' : i % 3 === 1 ? 'passed' : 'blocked') as 'failed' | 'passed' | 'blocked',
      ts: Date.now() - 60_000,
    }))
    const parsed = await jsonReport(results)
    // The case of result 500 (in the second chunk) is archived first, so it is an error with its index.
    const first = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'json-job',
      format: 'json',
      fields: {},
      report: await jsonReport([results[500]]),
    })
    await pool!.query('UPDATE test_cases SET is_archived = 1 WHERE id = (SELECT test_case_id FROM test_run_cases WHERE id = ?)', [first.written[0].testRunCaseId])
    const { jobId } = await job.enqueueAutomationIngest({ actorId: ids.pa, projectId: p, source: 'json-job', format: 'json', fields: {}, report: parsed })
    assert.equal((await drainUntilDone(jobId)).status, 'succeeded')
    const progress = (await jobRow(jobId)).progressPayload as Record<string, any>
    assert.equal(progress.format, 'json')
    assert.deepEqual(progress.results, { pass: 167, fail: 167, blocked: 166, skip: 0, notRun: 0 })
    assert.equal(progress.written, undefined)
    assert.deepEqual(progress.testErrors.map((e: { index: number; code: string }) => [e.index, e.code]), [[500, 'CASE_ARCHIVED']])
  })

  // ── WI-158a task-03: target=cases ───────────────────────────────────────────

  it('WI-158a: target=cases writes into existing cases by key, in a run found by title or id; cases never change', async () => {
    const p = await newProject('cases')
    const { createCase } = await import('./TestCaseService')
    const { createRun } = await import('./TestRunService')
    const made = []
    for (let i = 1; i <= 6; i++) made.push(await createCase({ actorId: ids.pa, projectId: p, title: `Manual case ${i}`, tags: ['manual'] }))
    const refs = made.map((c) => c.caseRef)
    const run = await createRun({ projectId: p, createdBy: ids.pa, name: 'Release 4.2 smoke', caseIds: made.slice(0, 3).map((c) => c.id) })
    const caseRows = () =>
      query<Record<string, unknown>>('SELECT id, title, folder_id, tags, automation_status, external_source, is_archived FROM test_cases WHERE project_id = ? ORDER BY case_ref', [p])
    const before = JSON.stringify(await caseRows())
    const post = async (results: import('../src/automation/json').JsonResult[], extra: Partial<Parameters<typeof ingest.ingestReport>[0]> = {}) =>
      ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'release-ci', format: 'json', target: 'cases', fields: {}, report: await jsonReport(results), ...extra })

    // Five keys (one lower case) into the run by title: same run, two cases added after the first three.
    const five = refs.slice(0, 5).map((key, i) => ({ key: i === 4 ? key.toLowerCase() : key, status: 'passed' as const }))
    const out = await post(five, { runName: 'Release 4.2 smoke' })
    assert.equal(out.run.id, run.id)
    assert.equal(out.run.created, false)
    assert.deepEqual(out.cases, { created: 0, existing: 5 })
    assert.equal(out.written.length, 5)
    assert.deepEqual(out.errors, [])
    const members = await query<{ test_case_id: string; position: number; status: string; executed_by: string }>(
      'SELECT test_case_id, position, status, executed_by FROM test_run_cases WHERE test_run_id = ? ORDER BY position',
      [run.id],
    )
    assert.deepEqual(members.map((m) => m.test_case_id), made.slice(0, 5).map((c) => c.id))
    assert.ok(members.every((m) => m.status === 'pass' && m.executed_by === ids.pa))
    const [runRow] = await query<{ is_automated: number; automation_source: string | null }>('SELECT is_automated, automation_source FROM test_runs WHERE id = ?', [run.id])
    assert.deepEqual({ ...runRow, is_automated: Number(runRow.is_automated) }, { is_automated: 0, automation_source: null })

    // An unknown key is an error with its index; the rest are written. The same post by run.id behaves the same.
    const unknown = await post([...five.slice(0, 4), { key: 'TC-99999', status: 'failed' }], { runOptions: { id: run.id } })
    assert.equal(unknown.run.id, run.id)
    assert.equal(unknown.written.length, 4)
    assert.deepEqual(unknown.errors.map((e) => [e.index, e.code]), [[4, 'CASE_NOT_FOUND']])

    // A required field left empty on a case not yet in the (manual) run: REQUIRED_FIELDS_UNFILLED, not added.
    const fieldId = createId()
    fieldIds.push(fieldId)
    await pool!.query("INSERT INTO custom_field_definitions (id, org_id, name, type, required, enabled) VALUES (?, ?, ?, 'text', 1, 1)", [fieldId, SEED_ORG_ID, `Spec cases required ${stamp}`])
    await pool!.query('INSERT INTO custom_field_project_assignments (id, field_id, project_id, active) VALUES (?, ?, ?, 1)', [createId(), fieldId, p])
    const required = await post([{ key: refs[0], status: 'failed' }, { key: refs[5], status: 'passed' }], { runName: 'Release 4.2 smoke' })
    assert.deepEqual(required.errors.map((e) => [e.index, e.code]), [[1, 'REQUIRED_FIELDS_UNFILLED']])
    assert.equal(required.written.length, 1)
    assert.equal(await count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ?', [run.id]), 5)
    await pool!.query('DELETE FROM custom_field_project_assignments WHERE field_id = ?', [fieldId])

    // run.id of a closed run: 409 RUN_NOT_EXECUTABLE before anything is written.
    const closed = await createRun({ projectId: p, createdBy: ids.pa, name: 'Closed run', caseIds: [made[0].id] })
    await pool!.query("UPDATE test_runs SET status = 'sealed' WHERE id = ?", [closed.id])
    const events = await count('SELECT COUNT(*) AS c FROM run_case_events', [])
    await assert.rejects(post(five, { runOptions: { id: closed.id } }), (err: unknown) => (err as { code?: string }).code === 'RUN_NOT_EXECUTABLE')
    assert.equal(await count('SELECT COUNT(*) AS c FROM run_case_events', []), events)
    assert.equal(await count("SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ? AND status <> 'not_run'", [closed.id]), 0)

    // No run: a new automated run holding exactly the found cases.
    const fresh = await post(refs.slice(0, 2).map((key) => ({ key, status: 'passed' as const })))
    assert.equal(fresh.run.created, true)
    const [freshRow] = await query<{ is_automated: number; automation_source: string }>('SELECT is_automated, automation_source FROM test_runs WHERE id = ?', [fresh.run.id])
    assert.equal(Number(freshRow.is_automated), 1)
    assert.equal(freshRow.automation_source, 'release-ci')
    assert.deepEqual(
      (await query<{ test_case_id: string }>('SELECT test_case_id FROM test_run_cases WHERE test_run_id = ? ORDER BY position', [fresh.run.id])).map((r) => r.test_case_id),
      made.slice(0, 2).map((c) => c.id),
    )

    // Nothing about the cases changed, and no Automated folder was made.
    assert.equal(JSON.stringify(await caseRows()), before)
    assert.equal(await count("SELECT COUNT(*) AS c FROM folders WHERE project_id = ? AND external_source = 'automation'", [p]), 0)
    const [audit] = await query<{ metadata: unknown }>("SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'run.automation_ingested' ORDER BY created_at DESC LIMIT 1", [fresh.run.id])
    const meta = typeof audit.metadata === 'string' ? JSON.parse(audit.metadata) : audit.metadata
    assert.equal(meta.target, 'cases')
  })

  it('WI-158a: findRunByTitle skips closed, recycled and building runs; the newest active wins', async () => {
    const p = await newProject('by-title')
    const { createRun } = await import('./TestRunService')
    const { createCase } = await import('./TestCaseService')
    const one = await createCase({ actorId: ids.pa, projectId: p, title: 'A case' })
    const older = await createRun({ projectId: p, createdBy: ids.pa, name: 'Same title', caseIds: [one.id] })
    const newer = await createRun({ projectId: p, createdBy: ids.pa, name: 'Same title', caseIds: [one.id] })
    await pool!.query('UPDATE test_runs SET created_at = DATE_ADD(created_at, INTERVAL 1 SECOND) WHERE id = ?', [newer.id])
    assert.equal((await ingest.findRunByTitle(p, 'same TITLE'))?.id, newer.id)
    await pool!.query("UPDATE test_runs SET status = 'sealed' WHERE id = ?", [newer.id])
    assert.equal((await ingest.findRunByTitle(p, 'Same title'))?.id, older.id)
    await pool!.query('UPDATE test_runs SET recycled_at = NOW() WHERE id = ?', [older.id])
    assert.equal(await ingest.findRunByTitle(p, 'Same title'), null)
  })

  // ── WI-158a task-04: run keys, complete, title pattern, milestone ───────────

  it('WI-158a: four shards with one run key, posted together, land in one run without gaps; complete; a new run after', async () => {
    const p = await newProject('shards-key')
    const shard = (n: number) =>
      jsonReport(Array.from({ length: 30 }, (_, i) => ({ path: ['Shard'], title: `s${n}-t${String(i).padStart(2, '0')}`, status: 'passed' as const })))
    const post = async (n: number, runOptions: Record<string, unknown> = {}) =>
      ingest.ingestReport({
        actorId: ids.pa,
        projectId: p,
        source: 'shard-ci',
        format: 'json',
        fields: { run_id: '4711', env_name: 'staging' },
        runOptions: { key: ['run_id'], titlePattern: '%{env_name} nightly %{missing}', ...runOptions },
        report: await shard(n),
      })
    const outs = await Promise.all([0, 1, 2, 3].map((n) => post(n)))
    const runIds = new Set(outs.map((o) => o.run.id))
    assert.equal(runIds.size, 1)
    assert.equal(outs.filter((o) => o.run.created).length, 1)
    const runId = outs[0].run.id
    const [posStats] = await query<{ n: number; d: number; lo: number; hi: number }>(
      'SELECT COUNT(*) AS n, COUNT(DISTINCT position) AS d, MIN(position) AS lo, MAX(position) AS hi FROM test_run_cases WHERE test_run_id = ?',
      [runId],
    )
    assert.deepEqual([Number(posStats.n), Number(posStats.d), Number(posStats.lo), Number(posStats.hi)], [120, 120, 0, 119])
    assert.equal(await count("SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ? AND status <> 'not_run'", [runId]), 120)
    const [runRow] = await query<{ title: string; external_source: string; external_id: string }>('SELECT title, external_source, external_id FROM test_runs WHERE id = ?', [runId])
    assert.equal(runRow.title, 'staging nightly')
    assert.equal(runRow.external_source, 'automation')
    assert.equal(runRow.external_id, ingest.runKeyHash('shard-ci', ['run_id'], { run_id: '4711' }))

    // Complete by key: sealed, ref cleared; the same key then makes a new run.
    const done = await ingest.completeAutomationRuns({ actorId: ids.pa, projectId: p, source: 'shard-ci', key: { run_id: '4711' } })
    assert.deepEqual(done.completed.map((r) => r.id), [runId])
    const [closed] = await query<{ status: string; external_id: string | null }>('SELECT status, external_id FROM test_runs WHERE id = ?', [runId])
    assert.deepEqual(closed, { status: 'sealed', external_id: null })
    assert.equal(await count("SELECT COUNT(*) AS c FROM audit_log WHERE entity_id = ? AND action = 'run.automation_completed'", [runId]), 1)
    const fifth = await post(4)
    assert.notEqual(fifth.run.id, runId)
    assert.equal(fifth.run.created, true)

    // Closed in the UI (status set directly): the key is released and a new run is made.
    await pool!.query("UPDATE test_runs SET status = 'sealed' WHERE id = ?", [fifth.run.id])
    const sixth = await post(5)
    assert.notEqual(sixth.run.id, fifth.run.id)
    const [released] = await query<{ external_id: string | null }>('SELECT external_id FROM test_runs WHERE id = ?', [fifth.run.id])
    assert.equal(released.external_id, null)

    // run.complete on a post closes it once its results are in.
    const once = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'shard-ci',
      format: 'json',
      fields: { run_id: '9000' },
      runOptions: { key: ['run_id'], complete: true },
      report: await shard(9),
    })
    assert.equal(once.run.completed, true)
    const [onceRow] = await query<{ status: string }>('SELECT status FROM test_runs WHERE id = ?', [once.run.id])
    assert.equal(onceRow.status, 'sealed')
    // Complete by runIds: already closed, another project's id, unknown key.
    const again = await ingest.completeAutomationRuns({ actorId: ids.pa, projectId: p, runIds: [once.run.id, projectId] })
    assert.deepEqual(again, { completed: [], alreadyClosed: [once.run.id], notFound: [projectId], refused: [] })
  })

  it('WI-158a: run options refused whole: unknown milestone (404), key name not in fields, key with id; milestone on a new run', async () => {
    const p = await newProject('options')
    const base = { actorId: ids.pa, projectId: p, source: 'opt-ci', format: 'json' as const }
    const report1 = await jsonReport([{ title: 'one', status: 'passed' }])
    await assert.rejects(
      ingest.ingestReport({ ...base, fields: {}, runOptions: { milestoneId: createId() }, report: report1 }),
      (err: unknown) => (err as { code?: string }).code === 'MILESTONE_NOT_FOUND',
    )
    await assert.rejects(
      ingest.ingestReport({ ...base, fields: { a: '1' }, runOptions: { key: ['b'] }, report: report1 }),
      (err: unknown) => err instanceof ingest.AutomationIngestError && err.code === 'VALIDATION_ERROR' && /\bb\b/.test(err.message),
    )
    await assert.rejects(
      ingest.ingestReport({ ...base, fields: { a: '1' }, runOptions: { key: ['a'], id: createId() }, report: report1 }),
      (err: unknown) => err instanceof ingest.AutomationIngestError && err.code === 'VALIDATION_ERROR',
    )
    assert.equal(await count('SELECT COUNT(*) AS c FROM test_runs WHERE project_id = ?', [p]), 0)
    const milestoneId = createId()
    await pool!.query('INSERT INTO milestones (id, project_id, milestone_ref, title, created_by) VALUES (?, ?, ?, ?, ?)', [milestoneId, p, 'MS-1', 'M1', ids.pa])
    const made = await ingest.ingestReport({ ...base, runName: 'With milestone', fields: {}, runOptions: { milestoneId }, report: report1 })
    const [row] = await query<{ milestone_id: string }>('SELECT milestone_id FROM test_runs WHERE id = ?', [made.run.id])
    assert.equal(row.milestone_id, milestoneId)
    const joined = await ingest.ingestReport({ ...base, runName: 'With milestone', fields: {}, runOptions: { milestoneId }, report: report1 })
    assert.equal(joined.run.created, false)
    assert.equal(joined.run.milestoneIgnored, true)
  })

  it('WI-158a: expandTitlePattern fills fields, drops unknown names, collapses spaces, cuts to 500', () => {
    assert.equal(ingest.expandTitlePattern('%{env_name} nightly %{missing}', { env_name: 'staging' }), 'staging nightly')
    assert.equal(ingest.expandTitlePattern('  %{a}   %{b}  ', {}), '')
    assert.equal(Array.from(ingest.expandTitlePattern('x'.repeat(600), {})).length, 500)
    // MySQL caps a named lock at 64 characters.
    const name = ingest.runKeyLockName(createId(), ingest.runKeyHash('shard-ci', ['run_id'], { run_id: '4711' }))
    assert.ok(name.length <= 64, `${name.length}`)
  })

  // ── WI-158a task-05: duration, error detail, attachment slots ───────────────

  it('WI-158a: duration written by the ingest, cleared by a result set on the screen; long errors cut to 65,000 bytes', async () => {
    const p = await newProject('duration')
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'dur-ci',
      format: 'json',
      fields: {},
      report: await jsonReport([
        { title: 'fast', status: 'passed', duration: 2.5 },
        { title: 'none', status: 'passed' },
        { title: 'long', status: 'failed', error: 'boom', detailMessage: 'x'.repeat(100_000), errorLocation: { file: 'a.spec.ts', line: 3, column: 7 } },
      ]),
    })
    const rows = await query<{ id: string; snapshot_title: string; duration_ms: number | null; comment: string | null; bytes: number }>(
      'SELECT id, snapshot_title, duration_ms, comment, LENGTH(comment) AS bytes FROM test_run_cases WHERE test_run_id = ?',
      [out.run.id],
    )
    const by = new Map(rows.map((r) => [r.snapshot_title, r]))
    assert.equal(by.get('fast')!.duration_ms, 2500)
    assert.equal(by.get('none')!.duration_ms, null)
    const long = by.get('long')!
    assert.ok(Number(long.bytes) <= 65_000)
    assert.ok(long.comment!.startsWith('boom\n\nat a.spec.ts:3:7\n\nxxx'))
    assert.ok(long.comment!.endsWith('… (cut)'))

    // The execution screen's write replaces the result, and the duration with it; History and audit as before.
    const { updateCaseResult } = await import('./ExecutionService')
    const events = await count('SELECT COUNT(*) AS c FROM run_case_events WHERE test_run_case_id = ?', [by.get('fast')!.id])
    await updateCaseResult({ projectId: p, testRunId: out.run.id, testRunCaseId: by.get('fast')!.id, actorId: ids.pa, status: 'fail', comment: 'by hand' })
    const [after] = await query<{ duration_ms: number | null; status: string; comment: string }>('SELECT duration_ms, status, comment FROM test_run_cases WHERE id = ?', [by.get('fast')!.id])
    assert.deepEqual(after, { duration_ms: null, status: 'fail', comment: 'by hand' })
    assert.equal(await count('SELECT COUNT(*) AS c FROM run_case_events WHERE test_run_case_id = ?', [by.get('fast')!.id]), events + 1)
  })

  it('BUG-468: a note (comment-only write) keeps the CI result: status, duration, executor and time', async () => {
    const p = await newProject('note')
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'note-ci',
      format: 'json',
      fields: {},
      report: await jsonReport([{ title: 'declines an expired card', status: 'failed', duration: 2.5, error: 'boom' }]),
    })
    type Row = { status: string; duration_ms: number | null; executed_by: string | null; executed_at: Date | null; comment: string | null }
    const read = async (id: string) =>
      (await query<Row>('SELECT status, duration_ms, executed_by, executed_at, comment FROM test_run_cases WHERE id = ?', [id]))[0]!
    const [{ id }] = await query<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ?', [out.run.id])
    const before = await read(id)
    assert.equal(before.duration_ms, 2500)
    const events = await count('SELECT COUNT(*) AS c FROM run_case_events WHERE test_run_case_id = ?', [id])
    const audits = await count("SELECT COUNT(*) AS c FROM audit_log WHERE entity_id = ? AND action = 'result.updated'", [id])

    const { updateCaseResult } = await import('./ExecutionService')
    // Another member saves a note, a little later: nothing but the comment changes.
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const answer = await updateCaseResult({ projectId: p, testRunId: out.run.id, testRunCaseId: id, actorId: ids.editor, comment: 'seen on staging' })
    assert.deepEqual(await read(id), { ...before, comment: 'seen on staging' })
    assert.equal(answer.status, 'fail')
    assert.equal(answer.executedBy, ids.pa)
    assert.equal(await count('SELECT COUNT(*) AS c FROM run_case_events WHERE test_run_case_id = ?', [id]), events, 'no event')
    assert.equal(await count("SELECT COUNT(*) AS c FROM audit_log WHERE entity_id = ? AND action = 'result.updated'", [id]), audits + 1, 'one audit row')
    const [audit] = await query<{ old_value: unknown; new_value: unknown }>(
      "SELECT old_value, new_value FROM audit_log WHERE entity_id = ? AND action = 'result.updated' ORDER BY created_at DESC, id DESC LIMIT 1",
      [id],
    )
    const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown>
    assert.deepEqual(
      { status: json(audit!.new_value).status, executedBy: json(audit!.new_value).executedBy, comment: json(audit!.new_value).comment },
      { status: 'fail', executedBy: ids.pa, comment: 'seen on staging' },
    )
    assert.equal(json(audit!.old_value).comment, 'boom')

    // null clears the note, still keeping the result.
    await updateCaseResult({ projectId: p, testRunId: out.run.id, testRunCaseId: id, actorId: ids.editor, comment: null })
    assert.deepEqual(await read(id), { ...before, comment: null })

    // Refused: neither status nor comment; import fields without a status.
    await assert.rejects(updateCaseResult({ projectId: p, testRunId: out.run.id, testRunCaseId: id, actorId: ids.editor }), (e: unknown) => (e as { code?: string }).code === 'INVALID_STATUS')
    await assert.rejects(
      updateCaseResult({ projectId: p, testRunId: out.run.id, testRunCaseId: id, actorId: ids.pa, comment: 'x', executedAt: new Date().toISOString(), executedBy: ids.pa }),
      (e: unknown) => (e as { code?: string }).code === 'VALIDATION_ERROR',
    )

    // A write with the same status and a comment is a new result, as before: the duration is cleared.
    await updateCaseResult({ projectId: p, testRunId: out.run.id, testRunCaseId: id, actorId: ids.editor, status: 'fail', comment: 'again by hand' })
    const after = await read(id)
    assert.deepEqual({ status: after.status, duration_ms: after.duration_ms, executed_by: after.executed_by }, { status: 'fail', duration_ms: null, executed_by: ids.editor })
  })

  it("BUG-468: a note on an older run's result doesn't make it the case's Last result", async () => {
    const p = await newProject('note-last')
    const post = async (runName: string, status: 'failed' | 'passed') =>
      ingest.ingestReport({
        actorId: ids.pa,
        projectId: p,
        source: 'last-ci',
        runName,
        format: 'json',
        fields: {},
        report: await jsonReport([{ title: 'pays by card', status }]),
      })
    const older = await post('Older build', 'failed')
    const newer = await post('Newer build', 'passed')
    assert.notEqual(older.run.id, newer.run.id)
    const [{ id: olderCase, test_case_id: caseId }] = await query<{ id: string; test_case_id: string }>(
      'SELECT id, test_case_id FROM test_run_cases WHERE test_run_id = ?',
      [older.run.id],
    )
    // The older run's result is a day older.
    await pool!.query('UPDATE test_run_cases SET executed_at = DATE_SUB(executed_at, INTERVAL 1 DAY) WHERE id = ?', [olderCase])
    const lastResult = async () => (await query<{ last_result: string }>('SELECT last_result FROM test_cases WHERE id = ?', [caseId]))[0]!.last_result
    const { updateCaseResult } = await import('./ExecutionService')
    // Make last_result current after the backdating (a status write on the newer run re-derives it), then the note.
    const [{ id: newerCase }] = await query<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ?', [newer.run.id])
    await updateCaseResult({ projectId: p, testRunId: newer.run.id, testRunCaseId: newerCase, actorId: ids.pa, status: 'pass' })
    assert.equal(await lastResult(), 'pass')
    await updateCaseResult({ projectId: p, testRunId: older.run.id, testRunCaseId: olderCase, actorId: ids.editor, comment: 'flaky on staging' })
    assert.equal(await lastResult(), 'pass', 'the newer Pass stays the Last result')
    const [{ status }] = await query<{ status: string }>('SELECT status FROM test_run_cases WHERE id = ?', [olderCase])
    assert.equal(status, 'fail')
  })

  it('WI-158a: declared files get upload slots on written results, RESULT_NOT_WRITTEN otherwise', async () => {
    const p = await newProject('slots')
    const first = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'slot-ci',
      format: 'json',
      fields: {},
      report: await jsonReport([{ title: 'archived later', status: 'passed' }]),
    })
    await pool!.query('UPDATE test_cases SET is_archived = 1 WHERE id = (SELECT test_case_id FROM test_run_cases WHERE id = ?)', [first.written[0].testRunCaseId])
    const out = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'slot-ci',
      format: 'json',
      fields: {},
      report: await jsonReport([
        { title: 'with files', status: 'failed', attachments: [{ file: 'login.mp4', size: 1000 }, { refId: 'shot', file: 'shot.png', size: 10, contentType: 'image/png' }] },
        { title: 'archived later', status: 'failed', attachments: [{ file: 'lost.png', size: 10 }] },
      ]),
    })
    assert.equal(out.attachments?.length, 3)
    const [video, shot, lost] = out.attachments!
    assert.ok('upload' in video && 'upload' in shot)
    if ('upload' in video) {
      assert.equal(video.complete.body.contentType, 'video/mp4')
      assert.equal(video.complete.path, `/api/projects/${p}/attachments`)
      assert.equal(video.testRunCaseId, out.written[0].testRunCaseId)
      assert.ok('uploadId' in video.upload && video.upload.uploadId === video.complete.body.upload.uploadId)
    }
    if ('upload' in shot) assert.equal(shot.refId, 'shot')
    assert.ok('error' in lost && lost.error.code === 'RESULT_NOT_WRITTEN' && lost.index === 1)
    // A plain post answers no attachments member.
    assert.equal((await ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'slot-ci', format: 'json', fields: {}, report: await jsonReport([{ title: 'x', status: 'passed' }]) })).attachments, undefined)
    // Over 500 results with a file: refused before anything is queued.
    const big = await jsonReport(Array.from({ length: 501 }, (_, i) => ({ title: `b${i}`, status: 'passed' as const, ...(i === 0 ? { attachments: [{ file: 'a.png', size: 1 }] } : {}) })))
    await assert.rejects(
      job.enqueueAutomationIngest({ actorId: ids.pa, projectId: p, source: 'slot-ci', format: 'json', fields: {}, report: big }),
      (err: unknown) => err instanceof ingest.AutomationIngestError && err.code === 'ATTACHMENTS_NEED_SMALL_POST',
    )
    assert.equal(await count("SELECT COUNT(*) AS c FROM bulk_jobs WHERE project_id = ? AND job_type = 'automation_ingest'", [p]), 0)
  })

  // -------------------------------------------------------------------------
  // WI-158b (upload a Test Run with its results, part 2): attempts
  // -------------------------------------------------------------------------

  const attemptsOf = (runCaseId: string) =>
    query<{ attempt_no: number; status: string; comment: string | null; duration_ms: number | null; steps: unknown; post_id: string }>(
      'SELECT attempt_no, status, comment, duration_ms, steps, post_id FROM run_case_attempts WHERE test_run_case_id = ? ORDER BY attempt_no',
      [runCaseId],
    )

  it('WI-158b: a key failed then passed is Pass with 2 attempts and steps; a second post adds 3; a manual result adds none', async () => {
    const p = await newProject('attempts')
    const flaky = [
      { key: 'k1', status: 'failed' as const, error: 'boom', steps: [{ title: 'open', status: 'passed' }, { title: 'click', status: 'failed' }] },
      { key: 'k1', status: 'passed' as const, duration: 1.2 },
    ]
    const first = await ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'att-ci', format: 'json', fields: {}, report: await jsonReport(flaky) })
    assert.equal(first.tests.duplicates, 1)
    assert.equal(first.written.length, 1)
    const runCaseId = first.written[0].testRunCaseId
    const [rc] = await query<{ status: string; duration_ms: number | null }>('SELECT status, duration_ms FROM test_run_cases WHERE id = ?', [runCaseId])
    assert.deepEqual(rc, { status: 'pass', duration_ms: 1200 })
    let rows = await attemptsOf(runCaseId)
    assert.deepEqual(
      rows.map((r) => [r.attempt_no, r.status, r.comment, r.duration_ms]),
      [
        [1, 'fail', 'boom', null],
        [2, 'pass', null, 1200],
      ],
    )
    assert.deepEqual(rows[0].steps, [
      { title: 'open', status: 'pass', durationMs: null, error: null },
      { title: 'click', status: 'fail', durationMs: null, error: null },
    ])
    assert.equal(rows[1].steps, null)
    assert.equal(rows[0].post_id, rows[1].post_id)

    // The read: newest first, the executor's name, attemptCount on the run's reads.
    const read = await import('../src/runs/read')
    const listed = await read.listRunCaseAttempts({ actorId: ids.pa, projectId: p, runId: first.run.id, testRunCaseId: runCaseId })
    assert.deepEqual(listed.attempts.map((a) => [a.attemptNo, a.status]), [[2, 'pass'], [1, 'fail']])
    assert.equal(listed.attempts[1].executedBy?.name, 'Spec CI pa')
    assert.equal(listed.attempts[1].steps.length, 2)
    assert.equal(listed.next, null)

    // A second post, same run (by run title), fails: attempt 3 under a new post id; the result is Fail.
    const second = await ingest.ingestReport({
      actorId: ids.pa,
      projectId: p,
      source: 'att-ci',
      format: 'json',
      fields: {},
      runOptions: { id: first.run.id },
      report: await jsonReport([{ key: 'k1', status: 'failed', error: 'again' }]),
    })
    assert.equal(second.run.id, first.run.id)
    rows = await attemptsOf(runCaseId)
    assert.deepEqual(rows.map((r) => [r.attempt_no, r.status]), [[1, 'fail'], [2, 'pass'], [3, 'fail']])
    assert.notEqual(rows[2].post_id, rows[0].post_id)
    const [rc2] = await query<{ status: string }>('SELECT status FROM test_run_cases WHERE id = ?', [runCaseId])
    assert.equal(rc2.status, 'fail')
    const detail = await read.getRunDetail({ actorId: ids.pa, projectId: p, runId: first.run.id })
    assert.equal(detail.testRunCases.find((c) => c.testRunCaseId === runCaseId)!.attemptCount, 3)
    const page = await read.listRunMembershipsPage({ actorId: ids.pa, projectId: p, runId: first.run.id })
    assert.equal(page.memberships.find((m) => m.testRunCaseId === runCaseId)!.attemptCount, 3)

    // A person's result writes no attempt; History records it as before.
    const { updateCaseResult } = await import('./ExecutionService')
    const events = await count('SELECT COUNT(*) AS c FROM run_case_events WHERE test_run_case_id = ?', [runCaseId])
    await updateCaseResult({ projectId: p, testRunId: first.run.id, testRunCaseId: runCaseId, actorId: ids.pa, status: 'pass', comment: 'by hand' })
    assert.equal((await attemptsOf(runCaseId)).length, 3)
    assert.equal(await count('SELECT COUNT(*) AS c FROM run_case_events WHERE test_run_case_id = ?', [runCaseId]), events + 1)

    // Paging back with `before`; a run case of another run is 404; an outsider is refused.
    const older = await read.listRunCaseAttempts({ actorId: ids.pa, projectId: p, runId: first.run.id, testRunCaseId: runCaseId, before: 3, limit: 1 })
    assert.deepEqual(older.attempts.map((a) => a.attemptNo), [2])
    assert.deepEqual(older.next, { before: 2 })
    const other = await ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'att-ci', format: 'json', fields: {}, runName: `other-${stamp}`, report: await jsonReport([{ key: 'k1', status: 'passed' }]) })
    assert.notEqual(other.run.id, first.run.id)
    await assert.rejects(
      read.listRunCaseAttempts({ actorId: ids.pa, projectId: p, runId: other.run.id, testRunCaseId: runCaseId }),
      (err: unknown) => err instanceof read.RunReadError && err.code === 'MEMBERSHIP_NOT_FOUND',
    )
    const outsider = createId()
    await pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
      outsider,
      SEED_ORG_ID,
      `spec-auto-att-outsider-${stamp}@example.test`,
      'Spec CI attempts outsider',
      role.Viewer,
    ])
    await assert.rejects(
      read.listRunCaseAttempts({ actorId: outsider, projectId: p, runId: first.run.id, testRunCaseId: runCaseId }),
      (err: unknown) => err instanceof read.RunReadError && err.code === 'INSUFFICIENT_PERMISSIONS',
    )
  })

  it('WI-158b: a JUnit report with a testcase twice (fail, then pass) gives 2 attempts', async () => {
    const p = await newProject('attempts-junit')
    const { parseJunit } = await import('../src/automation/junit')
    const parsed = parseJunit(`<testsuite name="S">
  <testcase classname="c" name="flaky" time="0.4"><failure message="first try">stack</failure></testcase>
  <testcase classname="c" name="flaky" time="0.3"/>
</testsuite>`)
    const out = await ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'att-junit', format: 'junit', fields: {}, report: parsed })
    assert.equal(out.tests.duplicates, 1)
    const rows = await attemptsOf(out.written[0].testRunCaseId)
    assert.deepEqual(
      rows.map((r) => [r.attempt_no, r.status, r.comment, r.duration_ms]),
      [
        [1, 'fail', '[failure] first try\nstack', 400],
        [2, 'pass', null, 300],
      ],
    )
  })

  it('WI-158b: two posts at once on the same run case number their attempts 1..n without gaps or repeats', async () => {
    const p = await newProject('attempts-race')
    const first = await ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'race-ci', format: 'json', fields: {}, report: await jsonReport([{ key: 'r1', status: 'passed' }]) })
    const runId = first.run.id
    const runCaseId = first.written[0].testRunCaseId
    const post = async (n: number) =>
      ingest.ingestReport({
        actorId: ids.pa,
        projectId: p,
        source: 'race-ci',
        format: 'json',
        fields: {},
        runOptions: { id: runId },
        report: await jsonReport(Array.from({ length: n }, (_, i) => ({ key: 'r1', status: i % 2 ? ('passed' as const) : ('failed' as const) }))),
      })
    const outs = await Promise.all([post(3), post(2), post(4), post(1)])
    for (const out of outs) assert.equal(out.errors.length, 0)
    const rows = await attemptsOf(runCaseId)
    assert.deepEqual(rows.map((r) => r.attempt_no), Array.from({ length: 11 }, (_, i) => i + 1))
    // Each post's tries are consecutive.
    const runs = new Map<string, number[]>()
    for (const r of rows) runs.set(r.post_id, [...(runs.get(r.post_id) ?? []), r.attempt_no])
    assert.equal(runs.size, 5)
    for (const nos of runs.values()) assert.equal(nos[nos.length - 1] - nos[0] + 1, nos.length)
  })

  it('WI-158b: a queued post stores tries in its chunks and writes them under the job id', async () => {
    const tests = [
      ...Array.from({ length: 501 }, (_, i) => ({ key: `q${i}`, status: 'passed' as const })),
      { key: 'q0', status: 'failed' as const, error: 'late', ts: Date.parse('2026-11-12T10:00:00Z') },
      { key: 'q0', status: 'passed' as const },
    ]
    const p = await newProject('attempts-job')
    const parsed = await jsonReport(tests)
    assert.equal(parsed.tests.length, 501)
    const { jobId } = await job.enqueueAutomationIngest({ actorId: ids.pa, projectId: p, source: 'job-ci', format: 'json', fields: {}, report: parsed })
    // The chunk keeps tries' times as ISO strings; readChunkTests revives them.
    // The last occurrence keeps its own place, so q0 is the last test, in the second chunk.
    const chunks = await query<{ payload: unknown }>('SELECT payload FROM bulk_job_chunks WHERE job_id = ? ORDER BY chunk_index', [jobId])
    assert.equal(chunks.length, 2)
    const revived = chunks.flatMap((chunk) => job.readChunkTests(typeof chunk.payload === 'string' ? JSON.parse(chunk.payload) : chunk.payload))
    const q0 = revived.find((t) => t.key === 'q0')!
    assert.ok(q0.tries![1].executedAt instanceof Date)
    assert.equal(q0.tries![1].executedAt!.toISOString(), '2026-11-12T10:00:00.000Z')
    assert.equal((await drainUntilDone(jobId)).status, 'succeeded')
    const [rc] = await query<{ id: string }>(
      "SELECT trc.id FROM test_run_cases trc JOIN test_runs r ON r.id = trc.test_run_id WHERE r.project_id = ? AND trc.snapshot_title = 'q0'",
      [p],
    )
    const rows = await attemptsOf(rc.id)
    assert.deepEqual(rows.map((r) => [r.attempt_no, r.status, r.post_id]), [
      [1, 'pass', jobId],
      [2, 'fail', jobId],
      [3, 'pass', jobId],
    ])
  })

  it('BUG-465: a test with tries (fail, then pass) whose chunk runs again after a crash keeps 2 attempts and Pass', async () => {
    const tests = [
      ...Array.from({ length: 500 }, (_, i) => ({ key: `c${i}`, status: 'passed' as const })),
      { key: 'flaky', status: 'failed' as const, error: 'first try' },
      { key: 'flaky', status: 'passed' as const },
    ]
    const p = await newProject('attempts-crash')
    const parsed = await jsonReport(tests)
    assert.equal(parsed.tests.length, 501)
    const { jobId } = await job.enqueueAutomationIngest({ actorId: ids.pa, projectId: p, source: 'crash-ci', format: 'json', fields: {}, report: parsed })
    const chunks = await query<{ chunk_index: number; payload: unknown }>(
      'SELECT chunk_index, payload FROM bulk_job_chunks WHERE job_id = ? ORDER BY chunk_index',
      [jobId],
    )
    assert.equal(chunks.length, 2)
    const flakyChunk = chunks.find((chunk) =>
      job.readChunkTests(typeof chunk.payload === 'string' ? JSON.parse(chunk.payload) : chunk.payload).some((t) => t.key === 'flaky'),
    )!
    const first = await job.runAutomationIngestJob(await jobRow(jobId), { at: Date.now() })
    // A crash in the chunk holding the flaky test: it went back to pending before its done mark.
    await pool!.query("UPDATE bulk_job_chunks SET status = 'pending', result = NULL WHERE job_id = ? AND chunk_index = ?", [
      jobId,
      flakyChunk.chunk_index,
    ])
    const second = await job.runAutomationIngestJob(await jobRow(jobId), { at: Date.now() })
    assert.equal(second.resultEntityId, first.resultEntityId)
    const [rc] = await query<{ id: string; status: string }>(
      "SELECT id, status FROM test_run_cases WHERE test_run_id = ? AND snapshot_title = 'flaky'",
      [first.resultEntityId],
    )
    assert.equal(rc.status, 'pass')
    const rows = await attemptsOf(rc.id)
    assert.deepEqual(rows.map((r) => [r.attempt_no, r.status, r.post_id]), [
      [1, 'fail', jobId],
      [2, 'pass', jobId],
    ])
  })

  it('WI-158b: run summaries filter by automated and source; the sources list counts automated runs', async () => {
    const p = await newProject('browser-filters')
    const read = await import('../src/runs/read')
    const post = (source: string, runName: string) =>
      ingest.ingestReport({ actorId: ids.pa, projectId: p, source, runName, format: 'junit', fields: {}, report: report([pass('s', `${source}-t`)]) })
    const a1 = await post('alpha', 'Alpha 1')
    const a2 = await post('alpha', 'Alpha 2')
    const b1 = await post('beta', 'Beta 1')
    const { createRun } = await import('./TestRunService')
    const caseId = (await query<{ test_case_id: string }>('SELECT test_case_id FROM test_run_cases WHERE test_run_id = ? LIMIT 1', [a1.run.id]))[0].test_case_id
    const manual = await createRun({ createdBy: ids.pa, projectId: p, name: 'Manual 1', caseIds: [caseId] })
    const ids_ = async (extra: { automated?: boolean; source?: string; q?: string; limit?: number; before?: Date; beforeId?: string }) =>
      (await read.listProjectRunSummaries({ actorId: ids.pa, projectId: p, limit: 100, ...extra })).map((r) => r.id).sort()
    const all = await ids_({})
    assert.deepEqual(all, [a1.run.id, a2.run.id, b1.run.id, manual.id].sort())
    assert.deepEqual(await ids_({ automated: true }), [a1.run.id, a2.run.id, b1.run.id].sort())
    assert.deepEqual(await ids_({ automated: false }), [manual.id])
    assert.deepEqual(await ids_({ automated: true, source: 'beta' }), [b1.run.id])
    // source implies automated; with q the two narrow together.
    assert.deepEqual(await ids_({ source: 'alpha', q: 'alpha 2' }), [a2.run.id])
    assert.deepEqual(await ids_({ automated: false, source: 'alpha' }), [])
    // The cursor keeps the filter: page one alpha run at a time.
    const first = await read.listProjectRunSummaries({ actorId: ids.pa, projectId: p, limit: 1, source: 'alpha' })
    const second = await read.listProjectRunSummaries({ actorId: ids.pa, projectId: p, limit: 1, source: 'alpha', before: first[0].createdAt, beforeId: first[0].id })
    assert.deepEqual([first[0].id, second[0].id].sort(), [a1.run.id, a2.run.id].sort())

    assert.deepEqual((await read.listAutomationSources({ actorId: ids.pa, projectId: p })).sources, [
      { name: 'alpha', runCount: 2 },
      { name: 'beta', runCount: 1 },
    ])
    // A project with no automated runs has no sources.
    const empty = await newProject('browser-filters-none')
    assert.deepEqual((await read.listAutomationSources({ actorId: ids.pa, projectId: empty })).sources, [])
  })

  // ── BUG-455, BUG-456: Playwright test.fail() and never-started tests ─────────

  const stoppedFixture = () =>
    import('node:fs').then(({ readFileSync }) =>
      readFileSync(new URL('../src/automation/__fixtures__/playwright-report-fail-and-stopped.json', import.meta.url), 'utf8'),
    )
  const notRunTest = (classname: string, name: string): ParsedTest => ({ classname, name, status: 'skip', comment: null, notRun: true })

  it('BUG-456 (a): never-started tests on a new run: cases made, run cases Not run, counted and listed, no attempts', async () => {
    const { parsePlaywright } = await import('../src/automation/playwright')
    const p = await newProject('pw-stopped')
    const out = await ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'pw-fail', format: 'playwright', fields: {}, report: parsePlaywright(await stoppedFixture()) })
    assert.equal(out.tests.total, 4)
    assert.deepEqual(out.cases, { created: 4, existing: 0 })
    // BUG-455: the expected failure is Pass, the unexpected pass Fail.
    assert.deepEqual(out.results, { pass: 1, fail: 1, blocked: 0, skip: 0, notRun: 2 })
    assert.equal(out.written.length, 2)
    assert.deepEqual(
      out.notRun?.map((t) => [t.classname, t.name, t.reason]),
      [
        ['expected.spec.js › checkout', 'shows the order total', 'The run stopped before this test.'],
        ['expected.spec.js › checkout', 'sends the receipt email', 'The run stopped before this test.'],
      ],
    )
    const members = await query<{ id: string; snapshot_title: string; status: string; comment: string | null }>(
      'SELECT id, snapshot_title, status, comment FROM test_run_cases WHERE test_run_id = ? ORDER BY snapshot_title',
      [out.run.id],
    )
    assert.deepEqual(
      members.map((m) => [m.snapshot_title.replace('expected.spec.js › checkout › ', ''), m.status]),
      [
        ['applies a discount code (known bug)', 'fail'],
        ['rejects an expired card (known bug)', 'pass'],
        ['sends the receipt email', 'not_run'],
        ['shows the order total', 'not_run'],
      ],
    )
    assert.equal(members.find((m) => m.snapshot_title.includes('rejects an expired card'))?.comment, 'Failed as expected (marked test.fail()).')
    for (const listed of out.notRun ?? []) {
      assert.ok(members.some((m) => m.id === listed.testRunCaseId && m.status === 'not_run'), listed.name)
      assert.deepEqual(await attemptsOf(listed.testRunCaseId), [])
    }
    const [audit] = await query<{ metadata: unknown }>("SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'run.automation_ingested'", [out.run.id])
    const metadata = (typeof audit.metadata === 'string' ? JSON.parse(audit.metadata) : audit.metadata) as { results: unknown }
    assert.deepEqual(metadata.results, { pass: 1, fail: 1, blocked: 0, skip: 0, notRun: 2 })
  })

  it('BUG-456 (b): a run case already Pass keeps its result and attempts when a later post never started that test', async () => {
    const p = await newProject('pw-kept')
    const post = (tests: ParsedTest[]) =>
      ingest.ingestReport({ actorId: ids.pa, projectId: p, source: 'pw-kept', runName: 'Nightly', format: 'playwright', fields: {}, report: report(tests) })
    const first = await post([pass('kept.spec.ts', 'logs in'), pass('kept.spec.ts', 'logs out')])
    const runCaseId = first.written[0].testRunCaseId
    const before = await attemptsOf(runCaseId)
    assert.equal(before.length, 1)
    const second = await post([notRunTest('kept.spec.ts', 'logs in'), pass('kept.spec.ts', 'logs out')])
    assert.equal(second.run.id, first.run.id)
    assert.deepEqual(second.results, { pass: 1, fail: 0, blocked: 0, skip: 0, notRun: 1 })
    assert.deepEqual(second.notRun?.map((t) => [t.name, t.testRunCaseId]), [['logs in', runCaseId]])
    assert.deepEqual(second.written.map((w) => w.index), [1])
    const [rc] = await query<{ status: string }>('SELECT status FROM test_run_cases WHERE id = ?', [runCaseId])
    assert.equal(rc.status, 'pass')
    assert.deepEqual(await attemptsOf(runCaseId), before)
    // An answer with none has no list, and notRun 0.
    const third = await post([pass('kept.spec.ts', 'logs in')])
    assert.equal(third.notRun, undefined)
    assert.equal(third.results.notRun, 0)
  })

  it('BUG-456 (c): never-started tests in a queued post: the job counts results.notRun and writes nothing for them', async () => {
    const p = await newProject('pw-job')
    const tests = [...many('pw.job', 0, 501), notRunTest('pw.job', 'never a'), notRunTest('pw.job', 'never b')]
    const { jobId } = await job.enqueueAutomationIngest({ actorId: ids.pa, projectId: p, source: 'pw-job', format: 'playwright', fields: {}, report: report(tests) })
    assert.equal((await drainUntilDone(jobId)).status, 'succeeded')
    const row = await jobRow(jobId)
    const progress = row.progressPayload as Record<string, any>
    assert.deepEqual(progress.results, { pass: 451, fail: 50, blocked: 0, skip: 0, notRun: 2 })
    assert.equal(progress.tests.total, 503)
    assert.equal(progress.processed, 501)
    assert.equal(progress.notRun, undefined)
    const members = await query<{ id: string; status: string }>(
      "SELECT id, status FROM test_run_cases WHERE test_run_id = ? AND snapshot_title LIKE '%never %'",
      [row.resultEntityId],
    )
    assert.deepEqual(members.map((m) => m.status), ['not_run', 'not_run'])
    for (const m of members) assert.deepEqual(await attemptsOf(m.id), [])
  })

  // ── BUG-356 (D2): a CI post overwrites a recorded result whatever the run policy says ─────────

  it('BUG-356: under Never an Administrator re-posting a changed report to the same run overwrites its results', async () => {
    const SEED_ADMINISTRATOR_ID = '01SEED00000000000000000020' // the seed org's Administrator (not a Super Admin)
    const [{ settings: before }] = await query<{ settings: unknown }>('SELECT settings FROM organisations WHERE id = ?', [SEED_ORG_ID])
    try {
      await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [
        JSON.stringify({ allowEditingTestResults: 'never' }),
        SEED_ORG_ID,
      ])
      const p = await newProject('policy-never')
      const post = (tests: ParsedTest[]) =>
        ingest.ingestReport({ actorId: SEED_ADMINISTRATOR_ID, projectId: p, source: 'policy-ci', runName: 'Nightly', format: 'junit', fields: {}, report: report(tests) })
      const first = await post([pass('policy.Suite', 'one'), pass('policy.Suite', 'two')])
      assert.deepEqual(first.results, { pass: 2, fail: 0, blocked: 0, skip: 0, notRun: 0 })
      const second = await post([
        { classname: 'policy.Suite', name: 'one', status: 'fail', comment: 'broke' },
        pass('policy.Suite', 'two'),
      ])
      assert.equal(second.run.id, first.run.id)
      assert.deepEqual(second.errors, [])
      assert.deepEqual(second.results, { pass: 1, fail: 1, blocked: 0, skip: 0, notRun: 0 })
      const rows = await query<{ snapshot_title: string; status: string }>(
        'SELECT snapshot_title, status FROM test_run_cases WHERE test_run_id = ? ORDER BY snapshot_title',
        [first.run.id],
      )
      assert.deepEqual(rows.map((r) => r.status), ['fail', 'pass'])
    } finally {
      await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [
        before === null ? null : typeof before === 'string' ? before : JSON.stringify(before),
        SEED_ORG_ID,
      ])
    }
  })

  it('BUG-356: under Never a post into a run the pipeline did not make refuses recorded results per test', async () => {
    const SEED_ADMINISTRATOR_ID = '01SEED00000000000000000020' // the seed org's Administrator (not a Super Admin)
    const { runPolicyRefusalMessage } = await import('../src/runs/run-policy')
    const never = runPolicyRefusalMessage('allowEditingTestResults', 'never')
    const [{ settings: before }] = await query<{ settings: unknown }>('SELECT settings FROM organisations WHERE id = ?', [SEED_ORG_ID])
    try {
      await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [JSON.stringify({ allowEditingTestResults: 'never' }), SEED_ORG_ID])
      const p = await newProject('policy-cases')
      const { createCase } = await import('./TestCaseService')
      const { createRun } = await import('./TestRunService')
      const made = []
      for (let i = 1; i <= 3; i++) made.push(await createCase({ actorId: ids.pa, projectId: p, title: `Policy case ${i}`, tags: [] }))
      const refs = made.map((c) => c.caseRef)
      const manual = await createRun({ projectId: p, createdBy: ids.pa, name: 'Release run', caseIds: made.slice(0, 2).map((c) => c.id) })
      const post = async (results: import('../src/automation/json').JsonResult[], runId: string, actorId = SEED_ADMINISTRATOR_ID, source = 'policy-cases') =>
        ingest.ingestReport({ actorId, projectId: p, source, format: 'json', target: 'cases', fields: {}, runOptions: { id: runId }, report: await jsonReport(results) })
      const statuses = async (runId: string) =>
        (await query<{ status: string }>('SELECT status FROM test_run_cases WHERE test_run_id = ? ORDER BY position', [runId])).map((r) => r.status)
      const attempts = (runId: string) =>
        count('SELECT COUNT(*) AS c FROM run_case_attempts a JOIN test_run_cases c ON c.id = a.test_run_case_id WHERE c.test_run_id = ?', [runId])

      // 1. A person's run: first writes are never refused.
      const first = await post([{ key: refs[0], status: 'passed' }, { key: refs[1], status: 'passed' }], manual.id)
      assert.equal(first.run.id, manual.id)
      assert.equal(first.written.length, 2)
      assert.deepEqual(first.errors, [])

      // 2. A changed re-post: both recorded results refused (the same-status one too), the new case written.
      const changed = [{ key: refs[0], status: 'failed' as const }, { key: refs[1], status: 'passed' as const }, { key: refs[2], status: 'passed' as const }]
      const attemptsBefore = await attempts(manual.id)
      const second = await post(changed, manual.id)
      assert.deepEqual(second.errors.map((e) => [e.index, e.code, e.message]), [[0, 'RESULT_EDIT_FORBIDDEN', never], [1, 'RESULT_EDIT_FORBIDDEN', never]])
      assert.deepEqual(second.written.map((w) => w.caseRef), [refs[2]])
      assert.deepEqual(await statuses(manual.id), ['pass', 'pass', 'pass'])
      assert.equal(await attempts(manual.id), attemptsBefore + 1)

      // 3. A Super Admin passes Never.
      const admin = await post(changed, manual.id, SEED_ADMIN_ID)
      assert.deepEqual(admin.errors, [])
      assert.deepEqual(await statuses(manual.id), ['fail', 'pass', 'pass'])

      // 4. This source's own automated run, joined by run.id, is still overwritten.
      const auto = (status: 'pass' | 'fail') =>
        ingest.ingestReport({ actorId: SEED_ADMINISTRATOR_ID, projectId: p, source: 'policy-cases', runName: 'Nightly', format: 'junit', fields: {}, report: report([{ classname: 'policy.Auto', name: 'one', status, comment: null }]) })
      const own = await auto('pass')
      assert.equal(own.run.created, true)
      const ownAgain = await ingest.ingestReport({
        actorId: SEED_ADMINISTRATOR_ID, projectId: p, source: 'policy-cases', format: 'junit', fields: {}, runOptions: { id: own.run.id },
        report: report([{ classname: 'policy.Auto', name: 'one', status: 'fail', comment: 'broke' }]),
      })
      assert.equal(ownAgain.run.id, own.run.id)
      assert.deepEqual(ownAgain.errors, [])
      assert.deepEqual(await statuses(own.run.id), ['fail'])

      // 5. Another pipeline's automated run is not its own: a recorded result is refused.
      const other = await post([{ key: own.written[0].caseRef, status: 'passed' }], own.run.id, SEED_ADMINISTRATOR_ID, 'other-ci')
      assert.equal(other.run.id, own.run.id)
      assert.deepEqual(other.errors.map((e) => [e.code, e.message]), [['RESULT_EDIT_FORBIDDEN', never]])
      assert.deepEqual(await statuses(own.run.id), ['fail'])
    } finally {
      await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [
        before === null ? null : typeof before === 'string' ? before : JSON.stringify(before),
        SEED_ORG_ID,
      ])
    }
  })

  // ── BUG-366: a target "automated" post is refused whole while its folder is in the Recycle Bin ─────────

  const folderCounts = async (p: string) => ({
    runs: await count('SELECT COUNT(*) AS c FROM test_runs WHERE project_id = ?', [p]),
    folders: await count('SELECT COUNT(*) AS c FROM folders WHERE project_id = ?', [p]),
    cases: await count('SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ?', [p]),
  })
  const automationFolder = async (p: string, externalId: string) =>
    (await query<{ id: string; name: string }>(
      "SELECT id, name FROM folders WHERE project_id = ? AND external_source = 'automation' AND external_id = ?",
      [p, externalId],
    ))[0]
  const binPost = (p: string, source: string, tests: ParsedTest[]) =>
    ingest.ingestReport({ actorId: ids.pa, projectId: p, source, runName: 'Nightly', format: 'junit', fields: {}, report: report(tests) })
  const rejectsRecycled = (fn: () => Promise<unknown>, message: string) =>
    assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === 'FOLDER_RECYCLED' && (err as Error).message === message)
  const sourceMessage = (name: string) =>
    `The folder "${name}" that this pipeline's test cases go into is in the Recycle Bin. Restore it in Test Cases, then post the report again.`
  const rootMessage = (name: string) =>
    `The folder "${name}", where this pipeline's folder would be made, is in the Recycle Bin. Restore it in Test Cases, then post the report again.`

  it('BUG-366: Automated in the bin refuses a post with a new source; nothing written', async () => {
    const { recycleFolder } = await import('./TestCaseService')
    const p = await newProject('bin-root')
    await binPost(p, 'a', [pass('bin.A', 'one')])
    const root = await automationFolder(p, 'folder')
    await recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: root.id })
    const before = await folderCounts(p)
    await rejectsRecycled(() => binPost(p, 'b', [pass('bin.B', 'one')]), rootMessage('Automated'))
    assert.deepEqual(await folderCounts(p), before)
  })

  // The next two share one project: the source folder recycled, then restored.
  let binSourceProject = ''
  const binSourceTests = [pass('bin.S', 'known'), pass('bin.S', 'new')]

  it('BUG-366: the source folder in the bin refuses a post (known and new tests); nothing written, no empty run', async () => {
    const { recycleFolder } = await import('./TestCaseService')
    const p = (binSourceProject = await newProject('bin-source'))
    await binPost(p, 'bin-src', [pass('bin.S', 'known')])
    const folder = await automationFolder(p, 'folder:bin-src')
    await recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: folder.id })
    const before = await folderCounts(p)
    await rejectsRecycled(() => binPost(p, 'bin-src', binSourceTests), sourceMessage('bin-src'))
    assert.deepEqual(await folderCounts(p), before)
  })

  it('BUG-366: after the source folder is restored the same post records, the new case in that folder', async () => {
    const { restoreFolder } = await import('./TestCaseService')
    const p = binSourceProject
    const folder = await automationFolder(p, 'folder:bin-src')
    await restoreFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: folder.id })
    const tests = binSourceTests
    const out = await binPost(p, 'bin-src', tests)
    assert.equal(out.results.pass, 2)
    assert.deepEqual(out.errors, [])
    const [made] = await query<{ folder_id: string }>(
      "SELECT folder_id FROM test_cases WHERE project_id = ? AND title = 'bin.S › new'",
      [p],
    )
    assert.equal(made.folder_id, folder.id)
  })

  it('BUG-366: a source folder moved out of Automated is used while Automated is in the bin', async () => {
    const { recycleFolder, updateFolder } = await import('./TestCaseService')
    const p = await newProject('bin-moved')
    await binPost(p, 'moved', [pass('bin.M', 'one')])
    const folder = await automationFolder(p, 'folder:moved')
    await updateFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: folder.id, patch: { parentId: null } })
    await recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: (await automationFolder(p, 'folder')).id })
    const out = await binPost(p, 'moved', [pass('bin.M', 'one'), pass('bin.M', 'two')])
    assert.equal(out.results.pass, 2)
    assert.deepEqual(out.errors, [])
  })

  it('BUG-366: a target "cases" post is never refused for the Automated folder', async () => {
    const { createCase, recycleFolder } = await import('./TestCaseService')
    const p = await newProject('bin-cases')
    await binPost(p, 'x', [pass('bin.X', 'one')])
    await recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: (await automationFolder(p, 'folder')).id })
    const manual = await createCase({ actorId: ids.pa, projectId: p, title: 'Manual bin case' })
    const out = await ingest.ingestReport({
      actorId: ids.pa, projectId: p, source: 'x', format: 'json', target: 'cases', fields: {},
      report: await jsonReport([{ key: manual.caseRef, status: 'passed' }]),
    })
    assert.equal(out.results.pass, 1)
    assert.deepEqual(out.errors, [])
  })

  it('BUG-366: a 600-test post is refused before it is queued while the source folder is in the bin', async () => {
    const { recycleFolder } = await import('./TestCaseService')
    const p = await newProject('bin-queue')
    await binPost(p, 'bin-q', [pass('bin.Q', 'one')])
    const folder = await automationFolder(p, 'folder:bin-q')
    await recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: folder.id })
    const jobs = () => count("SELECT COUNT(*) AS c FROM bulk_jobs WHERE project_id = ? AND job_type = 'automation_ingest'", [p])
    const before = await jobs()
    await rejectsRecycled(
      () => job.enqueueAutomationIngest({ actorId: ids.pa, projectId: p, source: 'bin-q', format: 'junit', fields: {}, report: report(many('bin.Q', 0, 600)) }),
      sourceMessage('bin-q'),
    )
    assert.equal(await jobs(), before)
  })

  it('BUG-366: a queued job whose source folder goes to the bin fails on its next dispatch with the message', async () => {
    const { recycleFolder } = await import('./TestCaseService')
    const p = await newProject('bin-job')
    await binPost(p, 'bin-j', [pass('bin.J', 'one')])
    const { jobId } = await job.enqueueAutomationIngest({ actorId: ids.pa, projectId: p, source: 'bin-j', format: 'junit', fields: {}, report: report(many('bin.J', 0, 600)) })
    await recycleFolder({ actorId: SEED_ADMIN_ID, projectId: p, folderId: (await automationFolder(p, 'folder:bin-j')).id })
    assert.equal((await drainUntilDone(jobId)).status, 'failed')
    const row = await jobRow(jobId)
    assert.equal(row.attempts, 1)
    assert.ok((row.lastError ?? '').startsWith(sourceMessage('bin-j')), row.lastError ?? '')
  })
})
