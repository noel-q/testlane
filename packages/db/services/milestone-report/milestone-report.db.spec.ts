/**
 * PRJA-4345 (milestone report generation) against a real database and MinIO: access by effective level, the run and
 * milestone checks, the caps per format, the limit of 3 generating reports, a CSV job end to end (its rows match the
 * preview's total for a filter), Stop while queued and mid-run (no object left), the cleanup of an expired file, and
 * one audit row per action. Builds its own projects and removes them afterwards; writes data, so it runs only on a
 * disposable database (src/testing/disposable-db.ts), with S3 (MinIO) configured.
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/milestone-report/milestone-report.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../../src/testing/disposable-db'
import { createId } from '../../src/utils/id'

const skip = skipUnlessDisposable() || (process.env.S3_ATTACHMENTS_BUCKET ? false : 'S3 (MinIO) is not configured')
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

describe('Milestone reports on the database (PRJA-4345)', { skip }, () => {
  let svc: typeof import('./MilestoneReportService')
  let runner: typeof import('./runner')
  let data: typeof import('./data')
  let s3: typeof import('../../src/storage/s3-client')
  let bulk: typeof import('../BulkJobService')
  const stamp = Date.now().toString(36)
  let projectId = ''
  let otherProjectId = ''
  let milestoneId = ''
  let otherMilestoneId = ''
  let foreignMilestoneId = ''
  let bigMilestoneId = ''
  let bigRunId = ''
  let strayRunId = ''
  const runIds: string[] = []
  const pa = createId()
  const admin = createId()
  const editor = createId()
  const viewer = createId()
  const otherPa = createId()
  const keys: string[] = []

  const q = async (sql: string, params: unknown[] = []) => (await pool!.query(sql, params))[0]

  const config = (over: Partial<import('./MilestoneReportService').MilestoneReportConfig> = {}) => ({
    milestoneId,
    runIds,
    format: 'csv' as const,
    ...over,
  })

  async function rejects(p: Promise<unknown>, code: string) {
    await assert.rejects(p, (err: unknown) => {
      assert.equal((err as { code?: string }).code, code, (err as Error).message)
      return true
    })
  }

  before(async () => {
    svc = await import('./MilestoneReportService')
    runner = await import('./runner')
    data = await import('./data')
    s3 = await import('../../src/storage/s3-client')
    bulk = await import('../BulkJobService')
    const { createProject } = await import('../ProjectService')
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-mr-${stamp}`, name: `Spec MR ${stamp}` })).id
    otherProjectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-mr2-${stamp}`, name: `Spec MR2 ${stamp}` })).id
    const role = async (name: string) =>
      ((await q('SELECT id FROM role_definitions WHERE org_id = ? AND name = ? AND is_built_in = 1', [SEED_ORG_ID, name])) as { id: string }[])[0]!.id
    const [viewerRole, editorRole, paRole, adminRole] = [await role('Viewer'), await role('Editor'), await role('Project Administrator'), await role('Administrator')]
    const people: [string, string, string][] = [
      [pa, 'Spec PA', viewerRole],
      [admin, 'Spec Admin', adminRole],
      [editor, 'Spec Editor', viewerRole],
      [viewer, 'Spec Viewer', viewerRole],
      [otherPa, 'Spec Other PA', viewerRole],
    ]
    for (const [id, name, roleId] of people) {
      await q('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
        id, SEED_ORG_ID, `spec-mr-${id.slice(-6).toLowerCase()}-${stamp}@example.test`, name, roleId,
      ])
    }
    await q('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)', [
      createId(), projectId, pa, paRole, createId(), projectId, editor, editorRole, createId(), projectId, viewer, viewerRole,
      createId(), otherProjectId, otherPa, paRole,
    ])

    const milestone = async (project: string, ref: string, title: string) => {
      const id = createId()
      await q('INSERT INTO milestones (id, project_id, milestone_ref, title, created_by) VALUES (?, ?, ?, ?, ?)', [id, project, ref, title, SEED_ADMIN_ID])
      return id
    }
    milestoneId = await milestone(projectId, 'MS-1', 'Spec release milestone')
    otherMilestoneId = await milestone(projectId, 'MS-2', 'Spec other milestone')
    bigMilestoneId = await milestone(projectId, 'MS-3', 'Spec big milestone')
    foreignMilestoneId = await milestone(otherProjectId, 'MS-1', 'Spec foreign milestone')

    // Three runs of MS-1 (oldest first), one of MS-2; each case: title, status.
    const runs: [string, string, [string, string][]][] = [
      ['RUN-0001', milestoneId, [['Café ✓', 'pass'], ['Spec login', 'fail'], ['Spec logout', 'blocked'], ['Spec search', 'pass']]],
      ['RUN-0002', milestoneId, [['Spec export', 'fail'], ['Spec import', 'pass'], ['Spec share', 'not_run']]],
      ['RUN-0003', milestoneId, [['Spec print', 'pass'], ['=SUM(1) "quote"', 'skip']]],
      ['RUN-0004', otherMilestoneId, [['Spec stray', 'fail']]],
    ]
    let n = 0
    for (const [i, [ref, ms, cases]] of runs.entries()) {
      const runId = createId()
      await q('INSERT INTO test_runs (id, run_ref, project_id, title, created_by, milestone_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        runId, ref, projectId, `Spec run ${ref}`, SEED_ADMIN_ID, ms, new Date(Date.UTC(2026, 10, 20 + i)),
      ])
      if (ms === milestoneId) runIds.push(runId)
      else strayRunId = runId
      for (const [pos, [title, status]] of cases.entries()) {
        n += 1
        const caseId = createId()
        const trc = createId()
        await q('INSERT INTO test_cases (id, case_ref, project_id, title, position) VALUES (?, ?, ?, ?, ?)', [caseId, `MR-${n}`, projectId, title, n])
        await q(
          `INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, status, executed_by, executed_at, position, comment)
           VALUES (?, ?, ?, ?, ?, 'high', 'functional', ?, ?, ?, ?, ?)`,
          [trc, runId, caseId, `MR-${n}`, title, status, status === 'not_run' ? null : pa, status === 'not_run' ? null : new Date('2026-11-24T10:00:00Z'), pos, status === 'fail' ? 'Spec failed: see log' : null],
        )
      }
    }

    // A milestone with one run of 10,001 results (over the DOCX cap of 500; under the others).
    bigRunId = createId()
    await q('INSERT INTO test_runs (id, run_ref, project_id, title, created_by, milestone_id) VALUES (?, ?, ?, ?, ?, ?)', [
      bigRunId, 'RUN-0005', projectId, 'Spec big run', SEED_ADMIN_ID, bigMilestoneId,
    ])
    const conn = await pool!.getConnection()
    try {
      await conn.query('SET SESSION cte_max_recursion_depth = 20000')
      const prefix = `SPECMR${stamp}`.toUpperCase().slice(0, 14).padEnd(14, '0')
      await conn.query(
        `INSERT INTO test_cases (id, case_ref, project_id, title, position)
         WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10001)
         SELECT CONCAT(?, 'C', LPAD(n, 11, '0')), CONCAT('BIG-', n), ?, CONCAT('Spec big case ', n), n FROM seq`,
        [prefix, projectId],
      )
      await conn.query(
        `INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, status, position)
         SELECT CONCAT(?, 'R', SUBSTRING(tc.id, 16)), ?, tc.id, tc.case_ref, tc.title, 'medium', 'functional', 'pass', tc.position
           FROM test_cases tc WHERE tc.project_id = ? AND tc.case_ref LIKE 'BIG-%'`,
        [prefix, bigRunId, projectId],
      )
    } finally {
      conn.release()
    }
  })

  after(async () => {
    data?.setMilestoneReportPageSizeForTests(null)
    if (keys.length) await s3.deleteObjects(keys).catch(() => undefined)
    if (projectId) {
      await q("DELETE FROM bulk_jobs WHERE project_id IN (?, ?) AND job_type = 'milestone_report'", [projectId, otherProjectId])
      for (const p of [projectId, otherProjectId]) {
        await q('DELETE FROM milestone_reports WHERE project_id = ?', [p])
        await q('DELETE trc FROM test_run_cases trc JOIN test_runs r ON r.id = trc.test_run_id WHERE r.project_id = ?', [p])
        await q('DELETE FROM test_runs WHERE project_id = ?', [p])
        await q('DELETE FROM test_cases WHERE project_id = ?', [p])
        await q('DELETE FROM milestones WHERE project_id = ?', [p])
        await q('DELETE FROM folders WHERE project_id = ?', [p])
        await q('DELETE FROM audit_log WHERE project_id = ?', [p])
        await q('DELETE FROM ref_counters WHERE project_id = ?', [p]).catch(() => undefined)
        await q('DELETE FROM project_roles WHERE project_id = ?', [p])
        await q('DELETE FROM projects WHERE id = ?', [p])
      }
      await q('DELETE FROM notifications WHERE user_id IN (?, ?, ?, ?, ?)', [pa, admin, editor, viewer, otherPa])
      await q('DELETE FROM users WHERE id IN (?, ?, ?, ?, ?)', [pa, admin, editor, viewer, otherPa])
    }
  })

  it('access: Project Administrator and Administrator yes; Editor and Viewer 403; another project 404', async () => {
    const p1 = await svc.previewMilestoneReport({ actorId: pa, projectId, config: config() })
    assert.equal(p1.runs.length, 3)
    const p2 = await svc.previewMilestoneReport({ actorId: admin, projectId, config: config() })
    assert.equal(p2.totals.results, 9)
    await rejects(svc.previewMilestoneReport({ actorId: editor, projectId, config: config() }), 'FORBIDDEN')
    await rejects(svc.previewMilestoneReport({ actorId: viewer, projectId, config: config() }), 'FORBIDDEN')
    await rejects(svc.listMilestoneReports({ actorId: editor, projectId }), 'FORBIDDEN')
    await rejects(svc.previewMilestoneReport({ actorId: otherPa, projectId, config: config() }), 'PROJECT_NOT_FOUND')
  })

  it('a run of another milestone is refused; another project\'s milestone is 404', async () => {
    await rejects(svc.previewMilestoneReport({ actorId: pa, projectId, config: config({ runIds: [runIds[0]!, strayRunId] }) }), 'RUN_NOT_IN_MILESTONE')
    await rejects(svc.previewMilestoneReport({ actorId: pa, projectId, config: config({ milestoneId: foreignMilestoneId }) }), 'MILESTONE_NOT_FOUND')
    await rejects(svc.startMilestoneReport({ actorId: pa, projectId, config: config({ runIds: [strayRunId] }) }), 'RUN_NOT_IN_MILESTONE')
  })

  it('preview: header, summary, runs oldest first, totals, sections and 10 escaped sample rows; the filter counts', async () => {
    const p = await svc.previewMilestoneReport({ actorId: pa, projectId, config: config({ timeZone: 'Europe/London' }) })
    assert.equal(p.milestone.ref, 'MS-1')
    assert.equal(p.milestone.status, 'active')
    assert.deepEqual(p.runs.map((r) => r.ref), ['RUN-0001', 'RUN-0002', 'RUN-0003'])
    assert.deepEqual(p.runs.map((r) => r.resultCount), [4, 3, 2])
    assert.equal(p.summary.completionRate, 88.89)
    assert.deepEqual(p.totals, { cases: 9, results: 9 })
    assert.equal(p.sections.length, 1)
    assert.equal(p.sections[0]!.key, 'results')
    assert.equal(p.capExceeded, null)
    assert.equal((p.sampleHtml.match(/class="id">/g) ?? []).length, 9)
    assert.ok(p.sampleHtml.includes('Café ✓'))
    assert.ok(p.sampleHtml.includes('&quot;quote&quot;'), 'user text is escaped')
    assert.ok(!p.sampleHtml.includes('<script'))
    const pdf = await svc.previewMilestoneReport({ actorId: pa, projectId, config: config({ format: 'pdf' }) })
    assert.deepEqual(pdf.sections.slice(0, 2).map((s) => s.key), ['summary', 'runs'])
    assert.ok(pdf.sections.some((s) => s.key === 'results'))

    const f = await svc.previewMilestoneReport({
      actorId: pa,
      projectId,
      config: config({ options: { filter: [{ field: 'result', op: 'ne', value: 'pass' }] } }),
    })
    const [{ n }] = (await q(
      "SELECT COUNT(*) AS n FROM test_run_cases WHERE test_run_id IN (?, ?, ?) AND status <> 'pass'",
      runIds,
    )) as { n: number }[]
    assert.equal(f.totals.results, Number(n))
    assert.deepEqual(f.runs.map((r) => r.filteredCount), [2, 2, 1])
  })

  it('caps per format: DOCX at 500, PDF at 15,000, HTML at 25,000, CSV and XLSX at 200,000; none without case details', async () => {
    const big = (format: 'csv' | 'xlsx' | 'html' | 'pdf' | 'docx', caseDetails = true) =>
      svc.previewMilestoneReport({ actorId: pa, projectId, config: { milestoneId: bigMilestoneId, runIds: [bigRunId], format, options: { caseDetails } } })
    const docx = await big('docx')
    assert.deepEqual({ limit: docx.capExceeded?.limit, count: docx.capExceeded?.count }, { limit: 500, count: 10001 })
    assert.match(docx.capExceeded!.message, /the most a DOCX report can list is 500\. Choose fewer runs/)
    for (const format of ['csv', 'xlsx', 'html', 'pdf'] as const) assert.equal((await big(format)).capExceeded, null, format)
    assert.equal((await big('docx', false)).capExceeded, null)
  })

  it('every format starts (task-02 shipped PDF, DOCX, XLSX and HTML)', async () => {
    for (const format of ['pdf', 'docx', 'xlsx', 'html'] as const) {
      const r = await svc.startMilestoneReport({ actorId: pa, projectId, config: config({ format }) })
      assert.equal(r.status, 'queued')
      assert.ok(r.fileName.endsWith(`.${format}`))
      assert.equal((await svc.cancelMilestoneReport({ actorId: pa, projectId, reportId: r.id })).status, 'cancelled')
    }
  })

  it('Stop while the job waits for its turn: the runner never revives it (one cancel audit row, no notification, no file)', async () => {
    const report = await svc.startMilestoneReport({ actorId: pa, projectId, config: config() })
    const { bulkJobs } = await import('../../schema')
    const { db } = await import('../../src/index')
    const { eq, sql } = await import('drizzle-orm')
    const [jobRow] = await db.select().from(bulkJobs).where(sql`JSON_UNQUOTE(JSON_EXTRACT(${bulkJobs.payload}, '$.milestoneReportId')) = ${report.id}`)
    // Another report holds this process's slot; the runner has read the row (queued) and waits. The user stops it.
    const slot = globalThis as unknown as { __testlaneMilestoneReportBusy?: boolean }
    slot.__testlaneMilestoneReportBusy = true
    let beats = 0
    const result = await runner.runMilestoneReportJob(jobRow!, async () => {
      beats += 1
      if (beats === 1) {
        assert.equal((await svc.cancelMilestoneReport({ actorId: pa, projectId, reportId: report.id })).status, 'cancelled')
        slot.__testlaneMilestoneReportBusy = false
      }
    })
    assert.equal(result.progress.cancelled, true)
    const view = await svc.getMilestoneReport({ actorId: pa, projectId, reportId: report.id })
    assert.equal(view.status, 'cancelled')
    assert.equal(view.startedAt, null, 'never moved to running')
    const audit = (await q("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'milestone_report.cancelled'", [report.id])) as { n: number }[]
    assert.equal(Number(audit[0]!.n), 1)
    const notes = (await q("SELECT COUNT(*) AS n FROM notifications WHERE JSON_UNQUOTE(JSON_EXTRACT(payload, '$.milestoneReportId')) = ?", [report.id])) as { n: number }[]
    assert.equal(Number(notes[0]!.n), 0)
    await assert.rejects(s3.headObject(`org/${SEED_ORG_ID}/project/${projectId}/milestone-report/${report.id}`), (err: unknown) => s3.isMissingError(err))
    await db.update(bulkJobs).set({ status: 'succeeded', finishedAt: new Date() }).where(eq(bulkJobs.id, jobRow!.id))
  })

  it('the 4th generating report is 409; Stop while queued cancels at once; another Project Administrator may not stop it', async () => {
    const started = []
    for (let i = 0; i < 3; i++) started.push(await svc.startMilestoneReport({ actorId: pa, projectId, config: config() }))
    assert.ok(started.every((r) => r.status === 'queued' && r.canCancel))
    await rejects(svc.startMilestoneReport({ actorId: pa, projectId, config: config() }), 'REPORT_LIMIT')
    // Not the author and not an Administrator: 403. An org Administrator may.
    await q('UPDATE project_roles SET role_definition_id = (SELECT id FROM role_definitions WHERE org_id = ? AND name = ? AND is_built_in = 1) WHERE project_id = ? AND user_id = ?', [SEED_ORG_ID, 'Project Administrator', projectId, editor])
    await rejects(svc.cancelMilestoneReport({ actorId: editor, projectId, reportId: started[0]!.id }), 'FORBIDDEN')
    await q('UPDATE project_roles SET role_definition_id = (SELECT id FROM role_definitions WHERE org_id = ? AND name = ? AND is_built_in = 1) WHERE project_id = ? AND user_id = ?', [SEED_ORG_ID, 'Editor', projectId, editor])
    const byAdmin = await svc.cancelMilestoneReport({ actorId: admin, projectId, reportId: started[0]!.id })
    assert.equal(byAdmin.status, 'cancelled')
    for (const r of started.slice(1)) assert.equal((await svc.cancelMilestoneReport({ actorId: pa, projectId, reportId: r.id })).status, 'cancelled')
    await rejects(svc.cancelMilestoneReport({ actorId: pa, projectId, reportId: started[1]!.id }), 'REPORT_NOT_RUNNING')
    // Their jobs exit on claim without work.
    await bulk.drainBulkJobs({ workerId: `spec-mr-q-${stamp}` })
    const rows = (await q('SELECT status FROM milestone_reports WHERE id IN (?, ?, ?)', started.map((r) => r.id))) as { status: string }[]
    assert.deepEqual(rows.map((r) => r.status), ['cancelled', 'cancelled', 'cancelled'])
    // Another project's id is 404.
    await rejects(svc.getMilestoneReport({ actorId: otherPa, projectId: otherProjectId, reportId: started[0]!.id }), 'REPORT_NOT_FOUND')
  })

  let doneId = ''

  it('a CSV report end to end against MinIO: one row per filtered result, the bell, the download, audited', async () => {
    const filtered = config({ options: { filter: [{ field: 'result', op: 'ne', value: 'pass' }] } })
    const preview = await svc.previewMilestoneReport({ actorId: pa, projectId, config: filtered })
    const report = await svc.startMilestoneReport({ actorId: pa, projectId, config: filtered })
    doneId = report.id
    assert.equal(report.total, preview.totals.results)
    await bulk.drainBulkJobs({ workerId: `spec-mr-e2e-${stamp}` })
    const view = await svc.getMilestoneReport({ actorId: pa, projectId, reportId: report.id })
    assert.equal(view.status, 'succeeded', view.error ?? '')
    assert.equal(view.processed, view.total)
    assert.ok(view.byteSize && view.byteSize > 0)
    assert.match(view.fileName, /^SPEC-MR-[A-Z0-9]+-MS-1-milestone-report-\d{4}-\d{2}-\d{2}\.csv$/)
    assert.equal(view.expired, false)
    const [row] = (await q('SELECT object_key FROM milestone_reports WHERE id = ?', [report.id])) as { object_key: string }[]
    keys.push(row!.object_key)
    assert.equal(row!.object_key, `org/${SEED_ORG_ID}/project/${projectId}/milestone-report/${report.id}`)
    const text = Buffer.from(await s3.getObject(row!.object_key)).toString('utf8')
    assert.ok(text.startsWith('﻿"Milestone","Run key","Run title","Key","Title","Result"'))
    const lines = text.slice(1).split('\r\n').filter(Boolean)
    assert.equal(lines.length - 1, preview.totals.results, 'one row per filtered result')
    // The skip result's title starts with `=`: written with a leading `'` and its quotes doubled (BUG-221, WI-53).
    assert.ok(text.includes(`"'=SUM(1) ""quote"""`), 'formula guard and doubled quotes')
    assert.ok(!text.includes('"=SUM(1)'), 'no unguarded formula cell')
    assert.ok(text.includes('Spec failed: see log'))

    const notes = (await q("SELECT type, title, payload FROM notifications WHERE user_id = ? AND type = 'export_ready'", [pa])) as { title: string; payload: string | Record<string, unknown> }[]
    assert.equal(notes.length, 1)
    assert.equal(notes[0]!.title, `Milestone report ready: ${view.fileName}`)
    const payload = typeof notes[0]!.payload === 'string' ? JSON.parse(notes[0]!.payload) : notes[0]!.payload
    assert.equal(payload.milestoneReportId, report.id)
    assert.equal(payload.format, 'csv')

    const url = await svc.milestoneReportDownloadUrl({ actorId: admin, projectId, reportId: report.id })
    assert.match(url, /milestone-report/)
    await rejects(svc.milestoneReportDownloadUrl({ actorId: editor, projectId, reportId: report.id }), 'FORBIDDEN')

    const audit = (await q('SELECT action, COUNT(*) AS n FROM audit_log WHERE entity_id = ? GROUP BY action ORDER BY action', [report.id])) as { action: string; n: number }[]
    assert.deepEqual(audit.map((a) => [a.action, Number(a.n)]), [
      ['milestone_report.downloaded', 1],
      ['milestone_report.started', 1],
      ['milestone_report.succeeded', 1],
    ])
    await rejects(svc.cancelMilestoneReport({ actorId: pa, projectId, reportId: report.id }), 'REPORT_NOT_RUNNING')
  })

  it('Stop mid-run: the runner sees the flag between pages, leaves no object and ends cancelled', async () => {
    data.setMilestoneReportPageSizeForTests(1)
    const report = await svc.startMilestoneReport({ actorId: pa, projectId, config: config() })
    const [job] = (await q("SELECT id FROM bulk_jobs WHERE job_type = 'milestone_report' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.milestoneReportId')) = ?", [report.id])) as { id: string }[]
    const { bulkJobs } = await import('../../schema')
    const { db } = await import('../../src/index')
    const { eq } = await import('drizzle-orm')
    const [jobRow] = await db.select().from(bulkJobs).where(eq(bulkJobs.id, job!.id))
    let beats = 0
    const result = await runner.runMilestoneReportJob(jobRow!, async () => {
      beats += 1
      // After the second page has been asked for, the user presses Stop.
      if (beats === 2) await svc.cancelMilestoneReport({ actorId: pa, projectId, reportId: report.id })
    })
    data.setMilestoneReportPageSizeForTests(null)
    assert.equal(result.progress.cancelled, true)
    const view = await svc.getMilestoneReport({ actorId: pa, projectId, reportId: report.id })
    assert.equal(view.status, 'cancelled')
    assert.ok(view.processed >= 1 && view.processed < view.total, `${view.processed} of ${view.total}`)
    const key = `org/${SEED_ORG_ID}/project/${projectId}/milestone-report/${report.id}`
    await assert.rejects(s3.headObject(key), (err: unknown) => s3.isMissingError(err))
    const [row] = (await q('SELECT object_key FROM milestone_reports WHERE id = ?', [report.id])) as { object_key: string | null }[]
    assert.equal(row!.object_key, null)
    const audit = (await q("SELECT actor_id, metadata FROM audit_log WHERE entity_id = ? AND action = 'milestone_report.cancelled'", [report.id])) as { actor_id: string }[]
    assert.equal(audit.length, 1)
    assert.equal(audit[0]!.actor_id, pa)
    await q("UPDATE bulk_jobs SET status = 'succeeded', finished_at = NOW() WHERE id = ?", [job!.id])
  })

  it('N-BUG-79: an unknown failure on the last attempt shows one plain message everywhere; the detail stays out', async () => {
    const report = await svc.startMilestoneReport({ actorId: pa, projectId, config: config() })
    const { bulkJobs } = await import('../../schema')
    const { db } = await import('../../src/index')
    const { eq, sql } = await import('drizzle-orm')
    const [jobRow] = await db.select().from(bulkJobs).where(sql`JSON_UNQUOTE(JSON_EXTRACT(${bulkJobs.payload}, '$.milestoneReportId')) = ${report.id}`)
    // The last attempt (MAX_ATTEMPTS is 3); the failure comes from the heartbeat before the first page, as the Stop specs inject theirs.
    const thrown = await runner
      .runMilestoneReportJob({ ...jobRow!, attempts: 3 }, async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.5:3306 secret-detail')
      })
      .then(() => null, (err: unknown) => err as Error)
    assert.ok(thrown, 'the runner rethrows')
    // BulkJobService stores the thrown message as the job's last_error (and returns it in the jobs panel).
    assert.equal(thrown!.message, runner.MILESTONE_REPORT_FAILED_MESSAGE)
    assert.ok(!thrown!.message.includes('secret-detail'))
    const [row] = (await q('SELECT status, error FROM milestone_reports WHERE id = ?', [report.id])) as { status: string; error: string }[]
    assert.equal(row!.status, 'failed')
    assert.equal(row!.error, runner.MILESTONE_REPORT_FAILED_MESSAGE)
    const audit = (await q("SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'milestone_report.failed'", [report.id])) as { metadata: string | Record<string, unknown> }[]
    assert.equal(audit.length, 1)
    const meta = typeof audit[0]!.metadata === 'string' ? JSON.parse(audit[0]!.metadata) : audit[0]!.metadata
    assert.equal(meta.error, runner.MILESTONE_REPORT_FAILED_MESSAGE)
    const notes = (await q("SELECT payload FROM notifications WHERE type = 'job_failed' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.milestoneReportId')) = ?", [report.id])) as { payload: string | Record<string, unknown> }[]
    assert.equal(notes.length, 1)
    const payload = typeof notes[0]!.payload === 'string' ? JSON.parse(notes[0]!.payload) : notes[0]!.payload
    assert.equal(payload.error, runner.MILESTONE_REPORT_FAILED_MESSAGE)
    await db.update(bulkJobs).set({ status: 'failed', lastError: thrown!.message, finishedAt: new Date() }).where(eq(bulkJobs.id, jobRow!.id))
    const [job] = (await q('SELECT last_error FROM bulk_jobs WHERE id = ?', [jobRow!.id])) as { last_error: string }[]
    assert.ok(!job!.last_error.includes('secret-detail'))
  })

  it('N-BUG-79: a known refusal (TerminalJobError) keeps its own words in the row, audit, bell and job', async () => {
    const report = await svc.startMilestoneReport({ actorId: pa, projectId, config: config() })
    const { bulkJobs } = await import('../../schema')
    const { db } = await import('../../src/index')
    const { eq, sql } = await import('drizzle-orm')
    const [jobRow] = await db.select().from(bulkJobs).where(sql`JSON_UNQUOTE(JSON_EXTRACT(${bulkJobs.payload}, '$.milestoneReportId')) = ${report.id}`)
    // The milestone deleted while the report waited: the runner refuses with its own message.
    await q('UPDATE milestone_reports SET milestone_id = NULL WHERE id = ?', [report.id])
    const thrown = await runner.runMilestoneReportJob(jobRow!, async () => undefined).then(() => null, (err: unknown) => err as Error)
    const { TerminalJobError } = await import('../../src/bulk-jobs/terminal-error')
    assert.ok(thrown instanceof TerminalJobError)
    assert.equal(thrown.message, 'The milestone was deleted.')
    const [row] = (await q('SELECT status, error FROM milestone_reports WHERE id = ?', [report.id])) as { status: string; error: string }[]
    assert.deepEqual([row!.status, row!.error], ['failed', 'The milestone was deleted.'])
    const audit = (await q("SELECT metadata FROM audit_log WHERE entity_id = ? AND action = 'milestone_report.failed'", [report.id])) as { metadata: string | Record<string, unknown> }[]
    const meta = typeof audit[0]!.metadata === 'string' ? JSON.parse(audit[0]!.metadata) : audit[0]!.metadata
    assert.equal(meta.error, 'The milestone was deleted.')
    const notes = (await q("SELECT payload FROM notifications WHERE type = 'job_failed' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.milestoneReportId')) = ?", [report.id])) as { payload: string | Record<string, unknown> }[]
    const payload = typeof notes[0]!.payload === 'string' ? JSON.parse(notes[0]!.payload) : notes[0]!.payload
    assert.equal(payload.error, 'The milestone was deleted.')
    await db.update(bulkJobs).set({ status: 'failed', lastError: thrown.message, finishedAt: new Date() }).where(eq(bulkJobs.id, jobRow!.id))
  })

  it('the cleanup deletes an expired file; the report reads expired and its download is 410', async () => {
    assert.ok(doneId)
    await q('UPDATE milestone_reports SET expires_at = NOW() - INTERVAL 1 MINUTE WHERE id = ?', [doneId])
    const out = await svc.cleanupMilestoneReports()
    assert.ok(out.objectsDeleted >= 1)
    const key = `org/${SEED_ORG_ID}/project/${projectId}/milestone-report/${doneId}`
    await assert.rejects(s3.headObject(key), (err: unknown) => s3.isMissingError(err))
    const view = await svc.getMilestoneReport({ actorId: pa, projectId, reportId: doneId })
    assert.equal(view.expired, true)
    await rejects(svc.milestoneReportDownloadUrl({ actorId: pa, projectId, reportId: doneId }), 'REPORT_EXPIRED')
    const list = await svc.listMilestoneReports({ actorId: pa, projectId, limit: 2 })
    assert.equal(list.items.length, 2)
    assert.ok(list.nextCursor)
    const next = await svc.listMilestoneReports({ actorId: pa, projectId, limit: 50, cursor: list.nextCursor })
    // 10 from the specs above, plus the two N-BUG-79 failures.
    assert.equal(list.items.length + next.items.length, 12)
  })
  it('N-BUG-80: a project reset deletes its report files, then its report rows (counted)', async () => {
    // Runs last: it clears the spec project's content.
    const report = await svc.startMilestoneReport({ actorId: pa, projectId, config: config() })
    await bulk.drainBulkJobs({ workerId: `spec-mr-reset-${stamp}` })
    const [row] = (await q('SELECT status, object_key FROM milestone_reports WHERE id = ?', [report.id])) as { status: string; object_key: string | null }[]
    assert.equal(row!.status, 'succeeded')
    assert.ok(row!.object_key)
    keys.push(row!.object_key!)
    await s3.headObject(row!.object_key!)
    const before = (await q('SELECT COUNT(*) AS n FROM milestone_reports WHERE project_id = ?', [projectId])) as { n: number }[]
    assert.ok(Number(before[0]!.n) >= 1)
    // Only the succeeded report has a file left (the others were stopped, failed or expired above).
    const withFile = (await q('SELECT COUNT(*) AS n FROM milestone_reports WHERE project_id = ? AND object_key IS NOT NULL', [projectId])) as { n: number }[]
    assert.equal(Number(withFile[0]!.n), 1)
    const { clearProjectContentData } = await import('../../src/seed/clear')
    const { db } = await import('../../src/index')
    await q("UPDATE bulk_jobs SET status = 'succeeded', finished_at = COALESCE(finished_at, NOW()) WHERE project_id = ? AND status IN ('queued', 'running')", [projectId])
    const result = await clearProjectContentData(db, [projectId])
    assert.equal(result.counts.milestone_reports, Number(before[0]!.n))
    assert.ok(result.objects.deleted >= 1)
    const after = (await q('SELECT COUNT(*) AS n FROM milestone_reports WHERE project_id = ?', [projectId])) as { n: number }[]
    assert.equal(Number(after[0]!.n), 0)
    await assert.rejects(s3.headObject(row!.object_key!), (err: unknown) => s3.isMissingError(err))
  })
})
